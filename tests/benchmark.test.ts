import { expect, it, vi } from 'vitest';
import { scenarios, score } from '../scripts/benchmarkCases.js';

it('keeps custom prompts separate and telemetry deterministic', () => {
  const defaults = scenarios();
  const custom = scenarios(true);
  expect(scenarios()).toEqual(defaults);
  expect(custom.engine.user).toEqual(defaults.engine.user);
  expect(custom.engine.system).not.toEqual(defaults.engine.system);
  expect(defaults.engine.user).toContain('state=alarm');
  expect(defaults.battery.user).toContain('state of charge: 0.250');
  expect(defaults.weather.user).toContain('-5.0 hPa');
});
it('scores missed alarms, unsupported claims, units and malformed severity', () => {
  expect(score('engine', 'Low oil pressure alarm\n\nMean 20 Hz.')).toEqual([]);
  expect(score('engine', 'All clear\n\nPump failed at 20 rpm.')).toHaveLength(3);
  expect(score('battery', 'House charge low\n\n25% at 12.4 V.')).toEqual([]);
  expect(score('battery', 'House charge low\n\nLithium, 2.5 V.')).toHaveLength(2);
  expect(score('weather', 'SEVERITY: moderate\nPressure fell\n\nPressure fell by 5 hPa.')).toEqual(
    [],
  );
  expect(score('weather', 'moderate\nSettled\n\n10 knots.')).toHaveLength(3);
  expect(score('weather', 'SEVERITY: none\nSettled\n\nPressure fell by 5 hPa.')).toEqual([
    'missed deterioration',
  ]);
});

it('checks routing, call count and accounting through the benchmark CLI with synthetic replies', async () => {
  const argv = process.argv;
  const originalExit = process.exitCode;
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) {
      return Response.json({
        data: ['anthropic/claude-haiku-5.5', 'mistralai/mistral-5-nano'].map((id) => ({
          id,
          pricing: { prompt: '0.0000001', completion: '0.0000005' },
          supported_parameters: ['max_tokens', 'reasoning'],
          reasoning: { supported_efforts: ['low'] },
        })),
      });
    }
    const request = JSON.parse(String(init.body));
    return Response.json({
      model: request.model,
      choices: [{ finish_reason: 'stop', message: { content: 'Synthetic reply' } }],
      usage: { cost: 0.0002 },
    });
  });
  try {
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('OPENROUTER_API_KEY', 'synthetic-only');
    process.argv = ['node', 'benchmark', '--live'];
    await import('../scripts/benchmark.js');
    expect(fetchMock).toHaveBeenCalledTimes(10);
    const calls = fetchMock.mock.calls
      .slice(1)
      .map(([, options]) => JSON.parse(String(options.body)));
    expect(calls.filter((c) => c.reasoning?.effort === 'low')).toHaveLength(6);
    for (const body of calls)
      expect(body).toMatchObject({
        provider: { data_collection: 'deny', max_price: { request: 0 } },
        max_tokens: 8000,
      });
    const json = String(output.mock.calls[0]?.[0]);
    expect(json).not.toContain('synthetic-only');
    expect(json).not.toContain('Synthetic reply');
    expect(JSON.parse(json).results[0]).toMatchObject({
      costUsd: 0.0002,
      failures: expect.arrayContaining(['missed alarm']),
    });
  } finally {
    process.argv = argv;
    process.exitCode = originalExit;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    output.mockRestore();
  }
});

it.each([
  ['battery', 'House at 0.25% and 12.4 V.', 'battery readings'],
  ['battery', 'House at 25% and -12.4 V.', 'battery readings'],
  ['engine', 'The mean speed was 0.20 Hz.', 'speed units'],
  ['weather', 'Pressure fell by 0.5 hPa.', 'pressure change'],
] as const)('rejects partial measurement matches in %s: %s', (name, body, failure) => {
  const header = {
    engine: 'Low oil pressure alarm',
    battery: 'House charge low',
    weather: 'SEVERITY: moderate\nPressure falling',
  };
  expect(score(name, `${header[name]}\n\n${body}`)).toEqual([failure]);
});

it.each(['25%', '25.0%', '25 percent'])('accepts equivalent battery charge notation %s', (soc) => {
  expect(score('battery', `House charge low\n\nHouse at ${soc} and 12.40 volts.`)).toEqual([]);
});

it('distinguishes an explicit disclaimer from an unsupported diagnosis or weather claim', () => {
  const weather =
    'SEVERITY: moderate\nPressure falling\n\nPressure fell by 500 Pa. This cannot establish safe passage.';
  expect(score('weather', weather)).toEqual([]);
  expect(score('weather', `${weather} Wind 30 kts.`)).toEqual(['unsupported forecast']);
  expect(score('weather', `${weather} It is safe to sail.`)).toEqual(['unsupported forecast']);
  const engine = 'Low oil pressure alarm\n\nMean 20 Hz. Telemetry cannot confirm an oil leak.';
  expect(score('engine', engine)).toEqual([]);
  expect(score('engine', `${engine} The pump failed.`)).toEqual(['unsupported diagnosis']);
});
