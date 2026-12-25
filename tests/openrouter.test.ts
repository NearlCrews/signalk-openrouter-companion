import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenRouterClient, OpenRouterError } from '../src/core/openrouter.js';
import { jsonResponse } from './_mocks.js';

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

function makeClient(overrides: Partial<ConstructorParameters<typeof OpenRouterClient>[0]> = {}) {
  return new OpenRouterClient({
    apiKey: 'k',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'm',
    requestTimeoutMs: 60_000,
    referer: 'r',
    title: 't',
    ...overrides,
  });
}

describe('OpenRouterClient', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  // Safely extract and parse the request body from a fetch mock call.
  // Throws if the expected call index has no entry, avoiding non-null assertions.
  // biome-ignore lint/suspicious/noExplicitAny: test helper; callers assert specific fields
  function requestBody(call: number = 0): any {
    const c = fetchMock.mock.calls[call];
    if (!c) throw new Error(`expected fetch call at index ${call}`);
    return JSON.parse((c[1] as RequestInit).body as string);
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the exact preview body and reports missing price data distinctly', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'test' }, finish_reason: 'stop' }] }),
    );
    const c = makeClient({
      model: 'anthropic/test',
      reasoningEffort: 'low',
      provider: { dataCollection: 'deny' },
    });
    const prompt = { system: 'sys', user: 'usr' };
    const preview = c.requestBody(prompt);
    expect(preview).toEqual({
      model: 'anthropic/test',
      max_tokens: 8000,
      reasoning: { effort: 'low' },
      provider: { data_collection: 'deny' },
      messages: [
        {
          role: 'system',
          content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
        },
        { role: 'user', content: 'usr' },
      ],
    });
    expect((await c.complete(prompt)).costUnavailable).toBe(true);
    expect(requestBody()).toEqual(preview);
  });

  it('returns text and usage on a 200', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        choices: [{ message: { role: 'assistant', content: 'hello world' } }],
        model: 'anthropic/claude-haiku-4.5',
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
    const c = makeClient({
      apiKey: 'sk-test',
      model: 'anthropic/claude-haiku-4.5',
      requestTimeoutMs: 5000,
      referer: 'https://example.test',
      title: 'test-plugin',
    });
    const r = await c.complete({ system: 'sys', user: 'usr' });
    expect(r.text).toBe('hello world');
    expect(r.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cachedTokens: 0,
      cost: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = fetchMock.mock.calls[0];
    if (!firstCall) throw new Error('expected fetch call');
    const [url, init] = firstCall;
    expect(url).toBe(ENDPOINT);
    expect((init as RequestInit).method).toBe('POST');
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-test');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['HTTP-Referer']).toBe('https://example.test');
    expect(headers['X-OpenRouter-Title']).toBe('test-plugin');
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe('anthropic/claude-haiku-4.5');
    expect(body.messages).toEqual([
      {
        role: 'system',
        content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
      },
      { role: 'user', content: 'usr' },
    ]);
  });

  it('bounds a completion with room for a model that thinks before it writes', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }),
    );
    await makeClient().complete({ system: 's', user: 'u' });
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(body.max_tokens).toBe(8000);
    // Left to the model: a model whose thinking is mandatory answers 400 to a
    // request that turns it off, and the operator can pick any model.
    expect(body).not.toHaveProperty('reasoning');
  });

  it('uses a single model when every fallback duplicates the primary', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }),
    );
    await makeClient({ fallbackModels: [' m ', ''] }).complete({ system: 's', user: 'u' });
    expect(requestBody()).toEqual({
      model: 'm',
      max_tokens: 8000,
      messages: [
        { role: 'system', content: 's' },
        { role: 'user', content: 'u' },
      ],
    });
  });

  it.each([
    [429, { 'X-Should-Retry': 'false', 'Retry-After': '1' }],
    [402, {}],
    [402, { 'Retry-After': 'invalid' }],
  ] as const)('stops immediately for non-retryable %i responses', async (status, headers) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(status, {}, headers));
    await expect(makeClient().complete({ system: 's', user: 'u' })).rejects.toMatchObject({
      status,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([402, 408, 429])('observes the retry timing for HTTP %i', async (status) => {
    vi.useFakeTimers();
    try {
      const headers: Record<string, string> = {};
      if (status === 402) headers['Retry-After'] = '2';
      if (status === 429) headers['X-RateLimit-Reset'] = String(Date.now() + 2000);
      fetchMock
        .mockResolvedValueOnce(jsonResponse(status, {}, headers))
        .mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }));
      const pending = makeClient({ random: () => 0 }).complete({ system: 's', user: 'u' });
      await vi.advanceTimersByTimeAsync(status === 408 ? 249 : 1999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).text).toBe('ok');
      expect(requestBody(1)).toEqual(requestBody());
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks the budget before retrying an unreadable success body', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{'));
    const beforeRetry = vi.fn(async () => false);
    await expect(
      makeClient().complete({ system: 's', user: 'u', beforeRetry }),
    ).rejects.toMatchObject({ status: 0 });
    expect(beforeRetry).toHaveBeenCalledWith({ mayHaveBeenBilled: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['content_filter', 'tool_calls', null])(
    'rejects partial text with finish_reason %s',
    async (finish_reason) => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(200, { choices: [{ finish_reason, message: { content: 'SEVERITY: none' } }] }),
      );
      await expect(makeClient().complete({ system: 's', user: 'u' })).rejects.toMatchObject({
        status: 200,
        message: expect.stringContaining('finish_reason'),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([null, { choices: [{ message: { content: [{}] } }] }])(
    'classifies malformed JSON shapes as protocol errors',
    async (body) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, body));
      await expect(makeClient().complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(
        OpenRouterError,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('retries on 429 honoring Retry-After', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(429, { error: { code: 429, message: 'rate limit' } }, { 'retry-after': '1' }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient({ requestTimeoutMs: 5000 });
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(1500);
    const r = await p;
    expect(r.text).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('does not read a malformed Retry-After as seconds (falls back to backoff)', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        // "12abc" is neither all-digits nor an HTTP-date: parseRetryAfter must
        // return null (Number.parseInt would have wrongly read it as 12s), so
        // the retry waits only the backoff floor, not 12 seconds.
        jsonResponse(
          429,
          { error: { code: 429, message: 'rate limit' } },
          { 'retry-after': '12abc' },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient({ requestTimeoutMs: 5000, random: () => 0 });
    const p = c.complete({ system: 's', user: 'u' });
    // Backoff floor for the first retry is ~250ms; advancing 300ms (well under
    // 12s) must fire the retry if Retry-After was correctly ignored.
    await vi.advanceTimersByTimeAsync(300);
    const r = await p;
    expect(r.text).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('throws immediately on 401', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, { error: { code: 401, message: 'bad key' } }),
    );
    const c = makeClient({ requestTimeoutMs: 5000 });
    await expect(c.complete({ system: 's', user: 'u' })).rejects.toMatchObject({
      name: 'OpenRouterError',
      status: 401,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight request when caller signal aborts', async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    });
    const c = makeClient();
    const ctrl = new AbortController();
    const p = c.complete({ system: 's', user: 'u', abortSignal: ctrl.signal });
    ctrl.abort();
    await expect(p).rejects.toThrow();
  });

  it('gives up after 3 retries on 502', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(502, { error: { code: 502, message: 'down' } }));
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    const assertion = expect(p).rejects.toMatchObject({ status: 502 });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it('retries on transient 500 and eventually succeeds', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(500, { error: { code: 500, message: 'oops' } }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'after-retry' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.text).toBe('after-retry');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('retries on transient 502 and eventually succeeds', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(502, { error: { code: 502, message: 'bad gateway' } }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'after-502' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.text).toBe('after-502');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('retries on transient 504 and eventually succeeds', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(504, { error: { code: 504, message: 'gateway timeout' } }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'after-504' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.text).toBe('after-504');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('retries a rejected network call and succeeds on the next attempt', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce(
      jsonResponse(200, {
        choices: [{ message: { content: 'reconnected' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.text).toBe('reconnected');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('throws a transport OpenRouterError after 4 failed network attempts', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new Error('ECONNRESET'));
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    const assertion = expect(p).rejects.toMatchObject({
      name: 'OpenRouterError',
      status: 0,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it('retries when the internal request timeout fires, not treated as a caller abort', async () => {
    // Real timers: the request timeout is now AbortSignal.timeout, a platform
    // timer fake timers do not drive. A 10ms timeout fires quickly; the first
    // fetch only settles on abort, so the retry must come from the timeout, not
    // a caller abort (there is no caller signal here). random: () => 0 pins the
    // backoff to its floor (~250ms) so the test stays fast and deterministic.
    fetchMock
      .mockImplementationOnce((_url: string, init: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      })
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'recovered' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient({ requestTimeoutMs: 10, random: () => 0 });
    const r = await c.complete({ system: 's', user: 'u' });
    expect(r.text).toBe('recovered');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rethrows without retry when the caller signal is already aborted', async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        if (init.signal?.aborted) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    });
    const c = makeClient();
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      c.complete({ system: 's', user: 'u', abortSignal: ctrl.signal }),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries when the 200 response body cannot be parsed', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        new Response('this is not json', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'parsed-ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.text).toBe('parsed-ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('does not wait out the backoff when the caller aborts mid-delay', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(502, { error: { code: 502, message: 'down' } }));
    // random()=1 pins the first backoff rung at its full 500ms.
    const c = makeClient({ random: () => 1 });
    const ctrl = new AbortController();
    const p = c.complete({ system: 's', user: 'u', abortSignal: ctrl.signal });
    const assertion = expect(p).rejects.toThrow();
    // Let the first attempt fail and enter the 500ms backoff, then abort.
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctrl.abort();
    await assertion;
    // The retry never fired: the backoff was cut short by the abort.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('throws on an empty completion and does not retry', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        choices: [{ message: { content: '' } }],
        usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
      }),
    );
    const c = makeClient();
    await expect(c.complete({ system: 's', user: 'u' })).rejects.toMatchObject({
      name: 'OpenRouterError',
      status: 200,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // OpenRouter answers 200 before the provider has finished, so a failure after
  // that point arrives inside the body, sometimes beside partial content.
  it.each([
    ['at the top level', { error: { code: 502, message: 'Provider returned error' } }],
    [
      'on the choice, beside partial content',
      {
        choices: [
          { message: { content: 'Wind is' }, error: { code: 429, message: 'Rate limited' } },
        ],
      },
    ],
    [
      'as a bare error finish',
      { choices: [{ message: { content: 'Wind is' }, finish_reason: 'error' }] },
    ],
  ])('retries a transient failure reported inside a 200 %s', async (_where, body) => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(200, body))
        .mockResolvedValueOnce(
          jsonResponse(200, { choices: [{ message: { content: 'Wind is easing.' } }] }),
        );
      const pending = makeClient().complete({ system: 's', user: 'u' });
      await vi.runAllTimersAsync();
      expect((await pending).text).toBe('Wind is easing.');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws at once on a terminal failure reported inside a 200', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        error: { code: 400, message: 'Context length exceeded' },
        choices: [{ message: { content: 'Wind is' } }],
      }),
    );
    await expect(makeClient().complete({ system: 's', user: 'u' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('Context length exceeded'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('marks a completion that stopped at the length limit', async () => {
    const reply = (finish_reason: string) =>
      jsonResponse(200, { choices: [{ message: { content: 'Wind is' }, finish_reason }] });
    fetchMock.mockResolvedValueOnce(reply('length')).mockResolvedValueOnce(reply('stop'));
    const c = makeClient();
    expect((await c.complete({ system: 's', user: 'u' })).truncated).toBe(true);
    expect((await c.complete({ system: 's', user: 'u' })).truncated).toBe(false);
  });

  it('applies equal jitter to the backoff at the lower bound (random() = 0)', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(502, { error: { code: 502, message: 'down' } }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    // First ladder rung is 500ms; equal jitter with random()=0 yields 500 * 0.5 = 250ms.
    const c = makeClient({ random: () => 0 });
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(249);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const r = await p;
    expect(r.text).toBe('ok');
    vi.useRealTimers();
  });

  it('applies equal jitter to the backoff at the upper bound (random() = 1)', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(502, { error: { code: 502, message: 'down' } }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    // First ladder rung is 500ms; equal jitter with random()=1 yields 500 * 1.0 = 500ms.
    const c = makeClient({ random: () => 1 });
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const r = await p;
    expect(r.text).toBe('ok');
    vi.useRealTimers();
  });

  it('retries on 429 honoring a Retry-After given as an HTTP-date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    // An HTTP-date two seconds out. parseRetryAfter cannot read it as an integer
    // count of seconds, so it falls through to Date.parse and yields a 2000ms
    // wait measured against the current (faked) clock.
    const retryAt = new Date(Date.now() + 2000).toUTCString();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(
          429,
          { error: { code: 429, message: 'rate limit' } },
          { 'retry-after': retryAt },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: 'date-ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    // random()=1 pins the jittered base rung at its full 500ms, well under the
    // 2000ms Retry-After, so the parsed date is what gates the retry.
    const c = makeClient({ random: () => 1 });
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const r = await p;
    expect(r.text).toBe('date-ok');
    vi.useRealTimers();
  });

  it('parses cost and cached tokens from usage', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        choices: [{ message: { content: 'hi' } }],
        model: 'anthropic/claude-haiku-4.5',
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          cost: 0.0042,
          prompt_tokens_details: { cached_tokens: 64 },
        },
      }),
    );
    const c = makeClient();
    const r = await c.complete({ system: 's', user: 'u' });
    expect(r.usage).toEqual({
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      cachedTokens: 64,
      cost: 0.0042,
    });
  });

  it('defaults cost and cached tokens to 0 when usage omits them', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        choices: [{ message: { content: 'hi' } }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      }),
    );
    const c = makeClient();
    const r = await c.complete({ system: 's', user: 'u' });
    expect(r.usage.cachedTokens).toBe(0);
    expect(r.usage.cost).toBe(0);
  });

  it('sends a cache_control breakpoint for an anthropic model', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({ model: 'anthropic/claude-haiku-4.5' });
    await c.complete({ system: 'SYS', user: 'U' });
    const body = requestBody();
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }],
    });
  });

  it('sends a plain system string for a non-anthropic model', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({ model: 'openai/gpt-5-mini' });
    await c.complete({ system: 'SYS', user: 'U' });
    const body = requestBody();
    expect(body.messages[0]).toEqual({ role: 'system', content: 'SYS' });
  });

  it('sends a models array and omits model when fallbacks are configured', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({
      model: 'anthropic/claude-haiku-4.5',
      fallbackModels: ['openai/gpt-5-mini'],
    });
    await c.complete({ system: 's', user: 'u' });
    const body = requestBody();
    expect(body.models).toEqual(['anthropic/claude-haiku-4.5', 'openai/gpt-5-mini']);
    expect(body.model).toBeUndefined();
  });

  it('surfaces a fallback model slug from the 200 body in result.model', async () => {
    // When a fallback answers instead of the primary, OpenRouter sets `model`
    // in the body to the model that actually served. result.model must reflect
    // that (body.model ?? cfg.model), so cost/usage is attributed correctly.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        choices: [{ message: { content: 'fell back' } }],
        model: 'openai/gpt-5-mini',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    const c = makeClient({
      model: 'anthropic/claude-haiku-4.5',
      fallbackModels: ['openai/gpt-5-mini'],
    });
    const r = await c.complete({ system: 's', user: 'u' });
    expect(r.model).toBe('openai/gpt-5-mini');
  });

  it('sends a cache_control breakpoint when only a fallback model is anthropic', async () => {
    // The breakpoint fires when the primary OR any fallback is Anthropic, since
    // a fallback may answer instead of the primary. Here cfg.model is OpenAI but
    // an Anthropic fallback is configured, so the system message still carries
    // the ephemeral cache marker.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({
      model: 'openai/gpt-5-mini',
      fallbackModels: ['anthropic/claude-haiku-4.5'],
    });
    await c.complete({ system: 'SYS', user: 'U' });
    const body = requestBody();
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }],
    });
  });

  it('trims and dedupes fallback slugs and drops blank entries', async () => {
    // A cleared admin-UI row leaves a blank string; a copy-pasted slug can
    // duplicate the primary or another fallback, and can arrive wearing the
    // spaces it was pasted with. All three are cleaned: blanks are dropped,
    // each slug is trimmed before it reaches the request body, and the Set
    // leaves each one once in first-seen order.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({
      model: 'anthropic/claude-haiku-4.5',
      fallbackModels: [
        '',
        '   ',
        '  openai/gpt-5-mini  ',
        'anthropic/claude-haiku-4.5',
        'openai/gpt-5-mini',
      ],
    });
    await c.complete({ system: 's', user: 'u' });
    const body = requestBody();
    expect(body.models).toEqual(['anthropic/claude-haiku-4.5', 'openai/gpt-5-mini']);
    expect(body.model).toBeUndefined();
  });

  it('tells beforeRetry that a request timeout may already have been billed', async () => {
    // A client-side timeout abandons a request the provider may still be
    // generating, and billing for. The caller counts that retry as a call of
    // its own; a 429 or gateway fault produced no generation and is free.
    // Real timers: the request timeout is AbortSignal.timeout, which fake
    // timers do not drive.
    fetchMock
      .mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { choices: [{ message: { content: 'recovered' } }], usage: {} }),
      );
    const seen: Array<{ mayHaveBeenBilled: boolean }> = [];
    const c = makeClient({ requestTimeoutMs: 10, random: () => 0 });
    const r = await c.complete({
      system: 's',
      user: 'u',
      beforeRetry: async (previous) => {
        seen.push(previous);
        return true;
      },
    });
    expect(r.text).toBe('recovered');
    expect(seen).toEqual([{ mayHaveBeenBilled: true }]);
  });

  it('does not mark a retryable HTTP status as timed out', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(429, { error: { message: 'slow down' } }))
      .mockResolvedValueOnce(
        jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
      );
    const seen: Array<{ mayHaveBeenBilled: boolean }> = [];
    const c = makeClient({ random: () => 0 });
    await c.complete({
      system: 's',
      user: 'u',
      beforeRetry: async (previous) => {
        seen.push(previous);
        return true;
      },
    });
    expect(seen).toEqual([{ mayHaveBeenBilled: false }]);
  });

  it('stops the retry ladder and throws when beforeRetry refuses', async () => {
    // What keeps a timing-out run from billing four generations against one
    // recorded budget call: the caller can end the ladder once its cap is spent.
    fetchMock.mockResolvedValue(jsonResponse(502, { error: { message: 'bad gateway' } }));
    const c = makeClient({ random: () => 0 });
    await expect(
      c.complete({ system: 's', user: 'u', beforeRetry: async () => false }),
    ).rejects.toMatchObject({ status: 502, message: 'bad gateway' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces the descriptive routing message from a terminal 503 to the caller', async () => {
    // A 503 whose body carries no provider_overloaded marker is the routing
    // form (no provider meets max_price / data_collection / zdr /
    // allow_fallbacks). It is terminal, and its message must reach the caller
    // with OpenRouter's text first and a pointer at the provider preferences
    // after it, so the failure report explains the config problem rather than
    // an opaque "HTTP 503".
    const routingMessage = 'No allowed providers are available for the selected model.';
    fetchMock.mockResolvedValue(
      jsonResponse(503, { error: { code: 503, message: routingMessage } }),
    );
    const c = makeClient();
    const err = await c.complete({ system: 's', user: 'u' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err).toMatchObject({ status: 503 });
    const message = (err as OpenRouterError).message;
    expect(message.startsWith(routingMessage)).toBe(true);
    expect(message).toContain('Check the OpenRouter provider preferences');
    expect(message).toContain('allowFallbacks');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // random()=1 pins the first ladder rung at its full 500 ms, so the header is
  // what gates the retry in both cases: a 2 second wait is honored, and an
  // hour-long one is capped at the 60 second ceiling rather than pinning the run.
  it.each([
    ['2', 2_000, 'after-overload'],
    ['3600', 60_000, 'after-cap'],
  ])('retries an overloaded 503 with Retry-After %s at %d ms', async (header, firesAt, reply) => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          {
            error: {
              code: 503,
              message: 'Provider overloaded',
              metadata: { error_type: 'provider_overloaded' },
            },
          },
          { 'retry-after': header },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    const c = makeClient({ random: () => 1 });
    const p = c.complete({ system: 's', user: 'u' });
    await vi.advanceTimersByTimeAsync(firesAt - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const r = await p;
    expect(r.text).toBe(reply);
    vi.useRealTimers();
  });

  it('gives up after 3 retries on a 503 that stays provider_overloaded', async () => {
    vi.useFakeTimers();
    // A fresh Response per attempt: a body reads once, and the classification
    // needs the error_type from every attempt's body, not just the first.
    fetchMock.mockImplementation(async () =>
      jsonResponse(503, {
        error: {
          code: 503,
          message: 'Provider overloaded',
          metadata: { error_type: 'provider_overloaded' },
        },
      }),
    );
    const c = makeClient();
    const p = c.complete({ system: 's', user: 'u' });
    // The exhausted-retry error keeps OpenRouter's own message: an overload is
    // not a routing problem, so the provider-preferences hint does not apply.
    const assertion = expect(p).rejects.toMatchObject({
      name: 'OpenRouterError',
      status: 503,
      message: 'Provider overloaded',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it('treats a 503 without a body as terminal and points at the provider preferences', async () => {
    // No body means no error_type to read, so the client cannot tell an
    // overload from a routing failure and must not spend the retry budget on
    // a guess. The bare status becomes the message, with the hint after it.
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    const c = makeClient();
    const err = await c.complete({ system: 's', user: 'u' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenRouterError);
    expect(err).toMatchObject({ status: 503 });
    const message = (err as OpenRouterError).message;
    expect(message.startsWith('HTTP 503.')).toBe(true);
    expect(message).toContain('Check the OpenRouter provider preferences');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends a provider object built from config', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({
      model: 'openai/gpt-5-mini',
      provider: {
        sort: 'price',
        dataCollection: 'deny',
        allowFallbacks: false,
        maxPrice: { prompt: 1, completion: 2 },
        zdr: true,
      },
    });
    await c.complete({ system: 's', user: 'u' });
    const body = requestBody();
    expect(body.provider).toEqual({
      sort: 'price',
      data_collection: 'deny',
      allow_fallbacks: false,
      max_price: { prompt: 1, completion: 2 },
      zdr: true,
    });
  });

  it('sends zdr:false explicitly (not silently dropped by truthiness check)', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({
      model: 'openai/gpt-5-mini',
      provider: { zdr: false },
    });
    await c.complete({ system: 's', user: 'u' });
    const body = requestBody();
    expect(body.provider).toBeDefined();
    expect(body.provider.zdr).toBe(false);
  });

  it('omits provider when no provider config is set', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: 'x' } }], usage: {} }),
    );
    const c = makeClient({ model: 'openai/gpt-5-mini' });
    await c.complete({ system: 's', user: 'u' });
    const body = requestBody();
    expect(body.provider).toBeUndefined();
  });

  it('does not retry a 503 whose error_type is not provider_overloaded', async () => {
    // Only the overloaded marker earns a retry. Any other error_type on a 503
    // is read as the routing form and fails fast on the first attempt.
    fetchMock.mockResolvedValue(
      jsonResponse(503, {
        error: {
          code: 503,
          message: 'No allowed providers are available for the selected model.',
          metadata: { error_type: 'provider_unavailable' },
        },
      }),
    );
    const c = makeClient();
    await expect(c.complete({ system: 's', user: 'u' })).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects from the backoff when the caller signal is already aborted at delay time', async () => {
    const ctrl = new AbortController();
    // Abort inside the fetch mock, after attempt() has passed its pre-fetch
    // aborted check. The 429 still resolves to a retry signal, so complete()
    // then calls delay() with an already-aborted signal and takes its early
    // reject path, before any second attempt is made.
    fetchMock.mockImplementationOnce(async () => {
      ctrl.abort(new Error('caller gone'));
      return jsonResponse(
        429,
        { error: { code: 429, message: 'rate limit' } },
        { 'retry-after': '1' },
      );
    });
    const c = makeClient();
    await expect(c.complete({ system: 's', user: 'u', abortSignal: ctrl.signal })).rejects.toThrow(
      'caller gone',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
