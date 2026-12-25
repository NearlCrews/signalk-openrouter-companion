import { OpenRouterClient, OpenRouterError } from '../src/core/openrouter.js';
import { DEFAULT_OPTIONS } from '../src/types.js';
import { scenarios, score } from './benchmarkCases.js';

const flags = process.argv.slice(2);
if (flags.some((flag) => !['--live', '--custom'].includes(flag)))
  throw new Error('Use --live or --custom.');
const live = flags.includes('--live');
const custom = flags.includes('--custom');
const prompts = scenarios(custom);
const endpoint = 'https://openrouter.ai/api/v1';
const variants = [
  { model: DEFAULT_OPTIONS.openrouter.model, low: false },
  { model: DEFAULT_OPTIONS.openrouter.model, low: true },
  { model: 'mistralai/mistral-5-nano', low: true },
];
const maxPrice = { prompt: 0.11, completion: 0.5, request: 0 };
const signal = AbortSignal.timeout(180000);

interface Model {
  id: string;
  supported_parameters?: string[];
  reasoning?: { supported_efforts?: string[] };
  pricing: { prompt: string; completion: string };
}

async function preflight(): Promise<void> {
  const response = await fetch(`${endpoint}/models`, {
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Catalog unavailable.');
  const catalog = (await response.json()) as { data: Model[] };
  for (const { model, low } of variants) {
    const info = catalog.data.find((m) => m.id === model);
    if (
      !info?.supported_parameters?.includes('max_tokens') ||
      (low &&
        (!info.supported_parameters.includes('reasoning') ||
          !info.reasoning?.supported_efforts?.includes('low'))) ||
      !(
        Number(info.pricing.prompt) <= maxPrice.prompt / 1e6 &&
        Number(info.pricing.completion) <= maxPrice.completion / 1e6
      )
    ) {
      throw new Error('Check benchmark model support and prices before running.');
    }
  }
}

async function run(): Promise<void> {
  const apiKey = live ? process.env.OPENROUTER_API_KEY : '';
  if (live) {
    if (!apiKey) throw new Error('OPENROUTER_API_KEY required.');
    await preflight();
  }
  const results = [];
  for (const { model, low } of variants) {
    const client = new OpenRouterClient({
      apiKey: apiKey ?? '',
      baseUrl: endpoint,
      model,
      requestTimeoutMs: 30000,
      referer: 'https://github.com/NearlCrews/signalk-openrouter-companion',
      title: 'Companion synthetic benchmark',
      provider: { dataCollection: 'deny', maxPrice },
      reasoningEffort: low ? 'low' : undefined,
    });
    for (const name of Object.keys(prompts) as (keyof typeof prompts)[]) {
      const prompt = prompts[name];
      const bytes = Buffer.byteLength(JSON.stringify(client.requestBody(prompt)));
      if (bytes > 6000) throw new Error('Unexpected benchmark payload size.');
      const row = { model, effort: low ? 'low' : 'default', name, bytes };
      if (!live) {
        results.push(row);
        continue;
      }
      signal.throwIfAborted();
      const start = performance.now();
      try {
        const answer = await client.complete({
          ...prompt,
          abortSignal: signal,
          beforeRetry: async () => false,
        });
        const failures = score(name, answer.text);
        if (answer.truncated) failures.push('truncated');
        results.push({
          ...row,
          servedBy: answer.model,
          ms: Math.round(performance.now() - start),
          costUsd: answer.costUnavailable ? null : answer.usage.cost,
          failures,
        });
      } catch (error) {
        const status = error instanceof OpenRouterError ? error.status : 0;
        results.push({ ...row, error: status || 'transport' });
        process.exitCode = 1;
        if ([401, 402, 403, 429].includes(status) || signal.aborted) break;
      }
    }
    if (process.exitCode) break;
  }
  console.log(JSON.stringify({ live, group: custom ? 'custom' : 'default', results }, null, 2));
}

await run().catch((error: unknown) => {
  console.error(
    error instanceof Error && error.message.startsWith('OPENROUTER_API_KEY')
      ? error.message
      : 'Benchmark stopped. Check catalog, pricing, model support and network access.',
  );
  process.exitCode = 1;
});
