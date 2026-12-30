import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type { Analyzer } from '../src/analyzers/Analyzer.js';
import type { AnalyzerId } from '../src/analyzers/ids.js';
import type { PluginRuntime, RouteRequest, RouteResponse, RouterLike } from '../src/core/api.js';
import { _resetOpenRouterApiState, getOpenApi, registerApiRoutes } from '../src/core/api.js';
import { OpenRouterError } from '../src/core/openrouter.js';
import createPlugin from '../src/index.js';
import {
  cleanupTmpDir,
  jsonResponse,
  type MockApp,
  makeMockApp,
  makePluginRuntime,
  makeRouter,
  makeTmpDir,
} from './_mocks.js';

interface RecordedRoute {
  method: 'get' | 'post';
  path: string;
  handler: (req: RouteRequest, res: RouteResponse) => unknown;
}

function makeRecordingRouter(): { router: RouterLike; routes: RecordedRoute[] } {
  const routes: RecordedRoute[] = [];
  const router: RouterLike = {
    get: (path, handler) => {
      routes.push({ method: 'get', path, handler });
    },
    post: (path, handler) => {
      routes.push({ method: 'post', path, handler });
    },
  };
  return { router, routes };
}

interface CapturedResponse {
  status: number;
  body: unknown;
}

function makeResponse(): { res: RouteResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 200, body: undefined };
  const res: RouteResponse = {
    status(code) {
      captured.status = code;
      return res;
    },
    json(body) {
      captured.body = body;
      return res;
    },
    send(body) {
      captured.body = body;
      return res;
    },
  };
  return { res, captured };
}

async function call(
  routes: RecordedRoute[],
  method: 'get' | 'post',
  path: string,
  req: RouteRequest = {},
): Promise<CapturedResponse> {
  const route = routes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`route ${method.toUpperCase()} ${path} not registered`);
  const { res, captured } = makeResponse();
  await route.handler(req, res);
  return captured;
}

async function callRoute(
  getRuntime: () => PluginRuntime | null,
  method: 'get' | 'post',
  path: string,
  req: RouteRequest = {},
): Promise<CapturedResponse> {
  const { router, routes } = makeRecordingRouter();
  registerApiRoutes(router, getRuntime);
  return call(routes, method, path, req);
}

function fakeAnalyzer(id: string): Analyzer {
  return { id, title: id, triggers: [] } as unknown as Analyzer;
}

describe('plugin REST API', () => {
  let dir: string;
  let app: MockApp;
  beforeEach(async () => {
    dir = await makeTmpDir();
    app = makeMockApp(dir);
  });
  afterEach(async () => {
    await cleanupTmpDir(dir);
  });

  describe('routes registered via registerWithRouter', () => {
    it('registers status, OpenRouter, history, fire, reports, prompt, and models routes', () => {
      const plugin = createPlugin(app as never);
      const { router, routes } = makeRecordingRouter();
      plugin.registerWithRouter(router);
      expect(routes.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort()).toEqual([
        'GET /api/analyzers/:id/prompt',
        'GET /api/analyzers/:id/reports',
        'GET /api/openrouter/models',
        'GET /api/status',
        'POST /api/analyzers/:id/fire',
        'POST /api/analyzers/:id/preview',
        'POST /api/influxdb/test',
        'POST /api/openrouter/test',
        'POST /api/questdb/test',
        'POST /api/signalk/test',
      ]);
    });

    it('publishes an OpenAPI doc whose operations match the registered routes', () => {
      // Both are built from the same route table; this guards the table
      // plumbing itself (a route added to the table must appear in both).
      const plugin = createPlugin(app as never);
      const { router, routes } = makeRecordingRouter();
      plugin.registerWithRouter(router);
      const doc = getOpenApi() as { paths: Record<string, Record<string, unknown>> };
      const docOps = Object.entries(doc.paths)
        .flatMap(([path, ops]) =>
          Object.keys(ops).map((method) => `${method.toUpperCase()} ${path}`),
        )
        .sort();
      const registered = routes
        .map((r) => `${r.method.toUpperCase()} ${r.path.replace('/:id/', '/{id}/')}`)
        .sort();
      expect(docOps).toEqual(registered);
    });

    it('documents the request bodies and the failures of each route', () => {
      const doc = getOpenApi() as {
        paths: Record<string, Record<string, { requestBody?: object; responses: object }>>;
      };
      const statuses = (path: string, method: string) =>
        Object.keys(doc.paths[path]?.[method]?.responses ?? {});
      expect(statuses('/api/status', 'get')).toEqual(['200', '503']);
      expect(statuses('/api/analyzers/{id}/fire', 'post')).toEqual([
        '200',
        '404',
        '409',
        '500',
        '503',
      ]);
      expect(statuses('/api/influxdb/test', 'post')).toEqual(['200', '400', '502']);
      expect(doc.paths['/api/influxdb/test']?.post?.requestBody).toBeDefined();
      expect(doc.paths['/api/questdb/test']?.post?.requestBody).toBeDefined();
      expect(doc.paths['/api/analyzers/{id}/fire']?.post?.requestBody).toBeUndefined();
    });

    it('returns 503 from /api/status before plugin start', async () => {
      const plugin = createPlugin(app as never);
      const { router, routes } = makeRecordingRouter();
      plugin.registerWithRouter(router);
      const r = await call(routes, 'get', '/api/status');
      expect(r.status).toBe(503);
      expect(r.body).toEqual({ ok: false, error: 'plugin not started' });
    });

    it('returns 503 from /api/status when started without an API key', async () => {
      const plugin = createPlugin(app as never);
      const { router, routes } = makeRecordingRouter();
      plugin.registerWithRouter(router);
      plugin.start({}, () => {});
      const r = await call(routes, 'get', '/api/status');
      expect(r.status).toBe(503);
    });

    it('returns live status after the router is initialized', async () => {
      app.availablePaths = ['propulsion.port.revolutions'];
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ columns: [], dataset: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        ),
      );
      const plugin = createPlugin(app as never);
      const { router, routes } = makeRecordingRouter();
      plugin.registerWithRouter(router);
      plugin.start({ openrouter: { apiKey: 'sk-test' } } as never, () => {});
      await plugin._whenReady();

      const r = await call(routes, 'get', '/api/status');
      expect(r.status).toBe(200);
      const body = r.body as {
        openrouter: { model: string; callsToday: number };
        history: { source: string; reachable: boolean | null };
        analyzers: Array<{
          id: string;
          enabled: boolean;
          hasSeverityFloor: boolean;
          cron: { enabled: boolean; pattern: string };
        }>;
      };
      expect(body.openrouter).not.toHaveProperty('apiKeySet');
      expect(body.openrouter.callsToday).toBe(0);
      expect(body.history).toEqual({ source: 'questdb', reachable: true });
      expect(body).not.toHaveProperty('questdb');
      // The status payload lists every analyzer with its enabled flag. Assert
      // one enabled analyzer is present plus the total count, rather than the
      // full set, to stay resilient to default flips.
      const enabled = new Set(body.analyzers.filter((a) => a.enabled).map((a) => a.id));
      expect(enabled.has('maintenance')).toBe(true);
      expect(body.analyzers).toHaveLength(7);
      // Each analyzer reports its cron trigger so the panel can render the
      // frequency dropdown: event-driven analyzers carry a disabled cron,
      // scheduled analyzers a pattern.
      const byId = new Map(body.analyzers.map((a) => [a.id, a]));
      expect(byId.get('maintenance')?.cron.enabled).toBe(false);
      expect(byId.get('health')?.cron).toEqual({ enabled: true, pattern: '0 8 * * *' });
      // hasSeverityFloor is derived from the config shape (only forecast's
      // section carries a severityFloor today), so the panel can render the
      // floor dropdown without a hardcoded id list.
      expect(byId.get('forecast')?.hasSeverityFloor).toBe(true);
      expect(byId.get('health')?.hasSeverityFloor).toBe(false);

      vi.unstubAllGlobals();
      await plugin.stop();
    });

    it('surfaces tokensToday and costToday in the openrouter block', async () => {
      const rt = makePluginRuntime({
        budget: {
          snapshot: () => ({ callsToday: 0, tokensToday: 4096, costToday: 0.12 }),
        } as never,
      });
      const r = await callRoute(() => rt, 'get', '/api/status');
      expect(r.status).toBe(200);
      const body = r.body as {
        ok: boolean;
        openrouter: { tokensToday: number; costToday: number };
      };
      expect(body.openrouter.tokensToday).toBe(4096);
      expect(body.openrouter.costToday).toBeCloseTo(0.12, 6);
    });
  });

  describe('/api/openrouter/test handler', () => {
    // The route's coalescing slot and cooldown are module state, so each case
    // starts from a clean one rather than inheriting the previous test's ping.
    beforeEach(() => {
      _resetOpenRouterApiState();
    });

    const okLlm = {
      complete: async () => ({
        text: 'OK',
        model: 'anthropic/claude-haiku-4.5',
        usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
      }),
    } as never as PluginRuntime['llm'];

    it('returns ok+token usage on a successful ping', async () => {
      const rt = makePluginRuntime({ llm: okLlm });
      const r = await callRoute(() => rt, 'post', '/api/openrouter/test');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({
        ok: true,
        model: 'anthropic/claude-haiku-4.5',
        totalTokens: 6,
        text: 'OK',
      });
    });

    it('coalesces concurrent pings onto one billable completion', async () => {
      // The route is deliberately outside the daily budget, which makes it the
      // one place a real completion is unmetered. Two presses must not be two
      // billed generations.
      let completes = 0;
      let releasePing: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        releasePing = resolve;
      });
      const rt = makePluginRuntime({
        llm: {
          complete: async () => {
            completes += 1;
            await gate;
            return { text: 'OK', model: 'm', usage: { totalTokens: 6 } };
          },
        } as never,
      });
      const { router, routes } = makeRecordingRouter();
      registerApiRoutes(router, () => rt);
      const first = call(routes, 'post', '/api/openrouter/test');
      const second = call(routes, 'post', '/api/openrouter/test');
      releasePing();
      const [a, b] = await Promise.all([first, second]);
      expect(completes).toBe(1);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
    });

    it('throttles a ping that follows one too closely', async () => {
      const rt = makePluginRuntime({ llm: okLlm });
      const { router, routes } = makeRecordingRouter();
      registerApiRoutes(router, () => rt);
      expect((await call(routes, 'post', '/api/openrouter/test')).status).toBe(200);
      const r = await call(routes, 'post', '/api/openrouter/test');
      expect(r.status).toBe(429);
      expect(r.body).toEqual({ ok: false, error: 'a test just ran; wait a few seconds' });
    });

    it('passes through OpenRouter HTTP status on error', async () => {
      const rt = makePluginRuntime({
        llm: {
          complete: async () => {
            throw new OpenRouterError(401, 'invalid key');
          },
        } as never,
      });
      const r = await callRoute(() => rt, 'post', '/api/openrouter/test');
      expect(r.status).toBe(401);
      expect(r.body).toMatchObject({ ok: false, status: 401, error: 'invalid key' });
    });
  });

  it('runs local alerts without a key, blocks manual cloud paths, and keeps previews available', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const path = 'electrical.batteries.house.capacity.stateOfCharge';
    app.availablePaths = ['electrical.batteries.house.voltage', path];
    const plugin = createPlugin(app as never);
    const { router, routes } = makeRecordingRouter();
    plugin.registerWithRouter(router);
    plugin.start(
      { openrouter: { localOnly: true }, history: { source: 'none' } } as never,
      () => {},
    );
    await plugin._whenReady();
    const stream = app.busFor<{ value: number; timestamp: string; $source: string }>(path);
    for (const value of [0.8, 0.2, 0.8])
      stream.push({ value, timestamp: new Date().toISOString(), $source: 'test' });
    await vi.waitFor(() => expect(app.published).toHaveLength(2));
    expect(app.registeredPuts).toHaveLength(0);
    const req = { params: { id: 'maintenance' } };
    expect((await call(routes, 'post', '/api/analyzers/:id/fire', req)).status).toBe(409);
    expect((await call(routes, 'post', '/api/openrouter/test')).status).toBe(409);
    expect((await call(routes, 'get', '/api/openrouter/models')).body).toMatchObject({ data: [] });
    expect((await call(routes, 'get', '/api/status')).body).toMatchObject({
      openrouter: { callsToday: 0, localOnly: true },
    });
    expect((await call(routes, 'post', '/api/analyzers/:id/preview', req)).status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    await plugin.stop();
  });

  it('previews disabled analyzers with saved routing and no completion or credentials', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    app.setSelfPath('electrical.batteries', { house: { voltage: { value: 12.3 } } });
    const plugin = createPlugin(app as never);
    const { router, routes } = makeRecordingRouter();
    plugin.registerWithRouter(router);
    plugin.start(
      {
        openrouter: {
          apiKey: 'sk-secret',
          provider: { zdr: true, maxPrice: { prompt: 1, secret: 'sk-secret' } },
        },
        history: { source: 'none' },
        analyzers: { health: { enabled: false, customSystemPrompt: 'example override' } },
      } as never,
      () => {},
    );
    await plugin._whenReady();
    request.mockClear();
    const preview = (id: string) =>
      call(routes, 'post', '/api/analyzers/:id/preview', { params: { id } });
    const health = await preview('health');
    expect(health.body).toMatchObject({
      example: false,
      body: { provider: { zdr: true }, max_tokens: 8000 },
    });
    expect(JSON.stringify(health.body)).toContain('example override');
    expect(JSON.stringify(health.body)).toContain('house');
    expect(JSON.stringify(health.body)).not.toContain('sk-secret');
    const example = await preview('alerts');
    expect(example.body).toMatchObject({ example: true });
    expect(JSON.stringify(example.body)).not.toContain('house');
    expect((await preview('forecast')).body).toMatchObject({ body: null });
    expect((await preview('missing')).status).toBe(404);
    expect(request).not.toHaveBeenCalled();
    expect(app.published).toHaveLength(0);
    await plugin.stop();
  });

  describe('/api/analyzers/:id/fire handler', () => {
    function makeRuntimeWithRouter(opts: {
      enabledIds: string[];
      runById?: (id: string, ctx: unknown) => Promise<string>;
    }): { rt: PluginRuntime; calls: Array<{ id: string; ctx: unknown }> } {
      const calls: Array<{ id: string; ctx: unknown }> = [];
      const runById =
        opts.runById ??
        (async (id: string, ctx: unknown): Promise<string> => {
          calls.push({ id, ctx });
          return 'reported';
        });
      const rt = makePluginRuntime({
        analyzers: opts.enabledIds.map(fakeAnalyzer),
        router: { runById } as never,
      });
      return { rt, calls };
    }

    it('returns 404 for an unknown analyzer id', async () => {
      const { rt } = makeRuntimeWithRouter({ enabledIds: ['health'] });
      const r = await callRoute(() => rt, 'post', '/api/analyzers/:id/fire', {
        params: { id: 'bogus' },
      });
      expect(r.status).toBe(404);
    });

    it('returns 503 before plugin start', async () => {
      const r = await callRoute(() => null, 'post', '/api/analyzers/:id/fire', {
        params: { id: 'health' },
      });
      expect(r.status).toBe(503);
    });

    it('returns 409 when the analyzer is disabled', async () => {
      const { rt } = makeRuntimeWithRouter({ enabledIds: ['maintenance'] });
      const r = await callRoute(() => rt, 'post', '/api/analyzers/:id/fire', {
        params: { id: 'health' },
      });
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ ok: false });
    });

    it('runs the named analyzer with a put-kind ctx on success', async () => {
      const { rt, calls } = makeRuntimeWithRouter({ enabledIds: ['health'] });
      const r = await callRoute(() => rt, 'post', '/api/analyzers/:id/fire', {
        params: { id: 'health' },
      });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, analyzer: 'health', outcome: 'reported' });
      expect(calls).toHaveLength(1);
      const first = calls[0];
      if (!first) throw new Error('Expected one analyzer call.');
      expect(first.id).toBe('health');
      expect((first.ctx as { kind: string }).kind).toBe('put');
    });

    it('returns 500 when the router run throws', async () => {
      const { rt } = makeRuntimeWithRouter({
        enabledIds: ['health'],
        runById: async () => {
          throw new Error('boom');
        },
      });
      const r = await callRoute(() => rt, 'post', '/api/analyzers/:id/fire', {
        params: { id: 'health' },
      });
      expect(r.status).toBe(500);
      expect(r.body).toMatchObject({ ok: false, error: 'boom' });
    });

    it('actually runs the named analyzer through a real TriggerRouter', async () => {
      // Regression: the fire endpoint must run the named analyzer end to end.
      // It previously dispatched a synthetic put path that matched no
      // analyzer's trigger, so nothing ran and no LLM call was recorded.
      const collectContext = vi.fn(async () => ({ ok: true }));
      const analyzer = {
        id: 'health',
        title: 'health',
        triggers: [],
        collectContext,
        buildPrompt: () => ({ system: 's', user: 'u' }),
        publishOutput: vi.fn(async () => {}),
      } as unknown as Analyzer;
      // makeRouter wires up working spy collaborators (canSpend, recordCall,
      // complete, publish) so the full router dance runs against fakes; see
      // makeRouterDeps in _mocks.ts.
      const { router: triggerRouter, mocks } = makeRouter([analyzer]);
      const rt = makePluginRuntime({
        analyzers: [analyzer],
        router: triggerRouter,
      });
      const r = await callRoute(() => rt, 'post', '/api/analyzers/:id/fire', {
        params: { id: 'health' },
      });
      expect(r.status).toBe(200);
      expect(collectContext).toHaveBeenCalledOnce();
      expect(mocks.complete).toHaveBeenCalledOnce();
      expect(mocks.recordCall).toHaveBeenCalledOnce();
    });
  });

  describe('/api/analyzers/:id/reports handler', () => {
    function makeRuntimeWithLog(logPath: string): PluginRuntime {
      return makePluginRuntime({
        analyzers: [fakeAnalyzer('health'), fakeAnalyzer('maintenance')],
        logPath,
      });
    }

    it('returns 404 for unknown analyzer', async () => {
      const rt = makeRuntimeWithLog('/tmp/missing.jsonl');
      const r = await callRoute(() => rt, 'get', '/api/analyzers/:id/reports', {
        params: { id: 'unknown' },
      });
      expect(r.status).toBe(404);
    });

    it('returns empty list when the log file does not exist', async () => {
      const rt = makeRuntimeWithLog(join(dir, 'never-written.jsonl'));
      const r = await callRoute(() => rt, 'get', '/api/analyzers/:id/reports', {
        params: { id: 'health' },
      });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, analyzer: 'health', reports: [] });
    });

    it('returns reports for the requested analyzer in newest-first order, respecting limit', async () => {
      const logPath = join(dir, 'reports.jsonl');
      const lines = [
        { ts: '2026-05-10T01:00:00Z', analyzer: 'health', trigger: 'cron', report: 'h1' },
        { ts: '2026-05-10T02:00:00Z', analyzer: 'maintenance', trigger: 'put', report: 'm1' },
        { ts: '2026-05-10T03:00:00Z', analyzer: 'health', trigger: 'cron', report: 'h2' },
        { ts: '2026-05-10T04:00:00Z', analyzer: 'health', trigger: 'cron', report: 'h3' },
      ];
      await writeFile(logPath, lines.map((l) => JSON.stringify(l)).join('\n'));
      const rt = makeRuntimeWithLog(logPath);

      const r = await callRoute(() => rt, 'get', '/api/analyzers/:id/reports', {
        params: { id: 'health' },
        query: { limit: '2' },
      });
      expect(r.status).toBe(200);
      const body = r.body as { reports: Array<{ report: string }> };
      expect(body.reports.map((x) => x.report)).toEqual(['h3', 'h2']);
    });

    it('widens past the first window and stitches the line it cut', async () => {
      // A log far larger than the first 256 KB window, with the requested
      // analyzer's entries only at the very start: the read has to widen, and
      // the line the first window opened in the middle of must still parse.
      const logPath = join(dir, 'reports.jsonl');
      const filler = JSON.stringify({
        ts: '2026-05-10T00:00:00Z',
        analyzer: 'maintenance',
        trigger: 'put',
        report: 'x'.repeat(2000),
      });
      const wanted = [1, 2, 3].map((i) =>
        JSON.stringify({
          ts: `2026-05-10T0${i}:00:00Z`,
          analyzer: 'aging',
          trigger: 'cron',
          report: `a${i}`,
        }),
      );
      await writeFile(
        logPath,
        [...wanted, ...Array.from({ length: 400 }, () => filler)].join('\n'),
      );
      const rt = makeRuntimeWithLog(logPath);

      const r = await callRoute(() => rt, 'get', '/api/analyzers/:id/reports', {
        params: { id: 'aging' },
        query: { limit: '10' },
      });
      const body = r.body as { reports: Array<{ report: string }> };
      expect(body.reports.map((x) => x.report)).toEqual(['a3', 'a2', 'a1']);
    });

    it('clamps limit into [1, 100]', async () => {
      const logPath = join(dir, 'reports.jsonl');
      await writeFile(
        logPath,
        Array.from({ length: 5 }, (_, i) =>
          JSON.stringify({
            ts: `2026-05-10T0${i}:00:00Z`,
            analyzer: 'health',
            trigger: 'cron',
            report: `r${i}`,
          }),
        ).join('\n'),
      );
      const rt = makeRuntimeWithLog(logPath);
      const { router, routes } = makeRecordingRouter();
      registerApiRoutes(router, () => rt);

      const overflow = await call(routes, 'get', '/api/analyzers/:id/reports', {
        params: { id: 'health' },
        query: { limit: '9999' },
      });
      expect((overflow.body as { reports: unknown[] }).reports).toHaveLength(5);

      const zero = await call(routes, 'get', '/api/analyzers/:id/reports', {
        params: { id: 'health' },
        query: { limit: '0' },
      });
      expect((zero.body as { reports: unknown[] }).reports).toHaveLength(1);
    });
  });

  describe('/api/analyzers/:id/prompt handler', () => {
    function makeRuntimeWithPromptOverride(id: AnalyzerId, custom?: string): PluginRuntime {
      const analyzers = custom ? { [id]: { customSystemPrompt: custom } } : {};
      return makePluginRuntime({ cfg: { analyzers } });
    }

    it('returns 404 for unknown analyzer', async () => {
      const rt = makeRuntimeWithPromptOverride('health');
      const r = await callRoute(() => rt, 'get', '/api/analyzers/:id/prompt', {
        params: { id: 'bogus' },
      });
      expect(r.status).toBe(404);
    });

    it('returns default prompt with current=null when no override is set', async () => {
      const rt = makeRuntimeWithPromptOverride('health');
      const r = await callRoute(() => rt, 'get', '/api/analyzers/:id/prompt', {
        params: { id: 'health' },
      });
      expect(r.status).toBe(200);
      const body = r.body as { analyzer: string; default: string; current: string | null };
      expect(body.analyzer).toBe('health');
      expect(body.default).toContain('marine electrical specialist');
      expect(body.current).toBeNull();
    });

    it('returns current=<override> when configured', async () => {
      const rt = makeRuntimeWithPromptOverride('health', 'CUSTOM_PROMPT');
      const r = await callRoute(() => rt, 'get', '/api/analyzers/:id/prompt', {
        params: { id: 'health' },
      });
      expect((r.body as { current: string | null }).current).toBe('CUSTOM_PROMPT');
    });
  });

  describe('/api/openrouter/models handler', () => {
    beforeEach(() => {
      _resetOpenRouterApiState();
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      _resetOpenRouterApiState();
    });

    const emptyRuntime = (): PluginRuntime => makePluginRuntime();

    it('serves the model list before plugin start (no runtime gate)', async () => {
      // The models route does not require a runtime, so the picker populates
      // before the plugin starts, the same way the prompt route serves its
      // compile-time default.
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ data: [{ id: 'x/y' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        ),
      );
      const r = await callRoute(() => null, 'get', '/api/openrouter/models');
      expect(r.status).toBe(200);
      const body = r.body as { ok: boolean; data: Array<{ id: string }> };
      expect(body.ok).toBe(true);
      expect(body.data[0]?.id).toBe('x/y');
    });

    it('proxies upstream JSON on success and caches the result', async () => {
      const fetchMock = vi.fn(
        async () =>
          new Response(JSON.stringify({ data: [{ id: 'a/b' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const rt = emptyRuntime();
      const { router, routes } = makeRecordingRouter();
      registerApiRoutes(router, () => rt);

      const first = await call(routes, 'get', '/api/openrouter/models');
      expect(first.status).toBe(200);
      expect((first.body as { data: Array<{ id: string }> }).data[0]?.id).toBe('a/b');

      // Second call within the TTL must not re-hit the upstream.
      const second = await call(routes, 'get', '/api/openrouter/models');
      expect(second.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps only the id and name of each model and skips malformed rows', async () => {
      const rows = [
        { id: 'a/b', name: 'A B', pricing: { prompt: '0' } },
        null,
        'c/d',
        { id: 7, name: 'numeric id' },
        { id: '  ' },
        { id: 'batch/only:batch' },
        { id: 'batch/other', endpoints: ['/api/v1/batches'] },
        { id: 'audio/only', architecture: { input_modalities: ['audio'] } },
        { id: 'image/only', architecture: { output_modalities: ['image'] } },
        {
          id: 'e/f',
          name: 3,
          endpoints: ['/api/v1/chat/completions'],
          architecture: { input_modalities: ['text'], output_modalities: ['text', 'image'] },
        },
      ];
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ data: rows }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        ),
      );
      const r = await callRoute(() => null, 'get', '/api/openrouter/models');
      expect(r.status).toBe(200);
      expect((r.body as { data: unknown[] }).data).toEqual([
        { id: 'a/b', name: 'A B' },
        { id: 'e/f' },
      ]);
    });

    it('does not reject a second models waiter when the first caller aborts', async () => {
      // Concurrent polls share one upstream fetch. Binding that fetch to
      // whichever caller arrived first let a stop() that aborts caller 1 fail
      // caller 2 with a 502, for a request caller 2 never cancelled.
      let releaseFetch: (r: Response) => void = () => {};
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              releaseFetch = resolve;
            }),
        ),
      );
      const controller = new AbortController();
      const withSignal = makeRecordingRouter();
      registerApiRoutes(withSignal.router, () => makePluginRuntime({ signal: controller.signal }));
      const withoutSignal = makeRecordingRouter();
      registerApiRoutes(withoutSignal.router, () => null);

      const aborting = call(withSignal.routes, 'get', '/api/openrouter/models');
      const other = call(withoutSignal.routes, 'get', '/api/openrouter/models');
      controller.abort();
      expect((await aborting).status).toBe(502);
      releaseFetch(
        new Response(JSON.stringify({ data: [{ id: 'a/b' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const survived = await other;
      expect(survived.status).toBe(200);
      expect((survived.body as { data: Array<{ id: string }> }).data[0]?.id).toBe('a/b');
    });

    it('returns 502 when upstream is unreachable', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response('Bad Gateway', {
              status: 502,
              headers: { 'content-type': 'text/plain' },
            }),
        ),
      );
      const rt = emptyRuntime();
      const r = await callRoute(() => rt, 'get', '/api/openrouter/models');
      expect(r.status).toBe(502);
      expect(r.body).toMatchObject({ error: 'upstream HTTP 502' });
    });
  });

  describe('/api/signalk/test handler', () => {
    it('tests the server before configuration and ignores supplied credentials', async () => {
      const getPaths = vi.fn().mockResolvedValue([]);
      const plugin = createPlugin(
        Object.assign(app, {
          getHistoryApi: async () => ({ getPaths, getValues: vi.fn(), getContexts: vi.fn() }),
        }) as never,
      );
      const { router, routes } = makeRecordingRouter();
      plugin.registerWithRouter(router);
      const response = await call(routes, 'post', '/api/signalk/test', {
        body: { url: 'https://unrelated.invalid', password: 'unused' },
      });
      expect(response).toEqual({ status: 200, body: { ok: true } });
      expect(getPaths).toHaveBeenCalledTimes(1);
      expect(getPaths.mock.calls[0]?.[0]).toMatchObject({ context: 'vessels.self' });
    });

    it('reports an unavailable provider without exposing its error', async () => {
      const { router, routes } = makeRecordingRouter();
      const runtime = makePluginRuntime({});
      const probe = vi.fn().mockRejectedValue(new Error('secret'));
      registerApiRoutes(router, () => runtime, { probe });
      const response = await call(routes, 'post', '/api/signalk/test');
      expect(probe).toHaveBeenCalledWith(runtime.signal);
      expect(response).toMatchObject({
        status: 502,
        body: { ok: false, error: expect.stringContaining('default history provider') },
      });
      expect(JSON.stringify(response.body)).not.toContain('secret');
    });

    it('reports a missing server API as unavailable', async () => {
      const { router, routes } = makeRecordingRouter();
      createPlugin(app as never).registerWithRouter(router);
      expect(await call(routes, 'post', '/api/signalk/test')).toMatchObject({
        status: 502,
        body: { ok: false },
      });
    });
  });

  describe('/api/questdb/test handler', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const makeRuntime = (url: string): PluginRuntime =>
      makePluginRuntime({
        cfg: { history: { source: 'questdb', questdb: { url } } },
      });

    it('returns 400 when no url and no plugin runtime', async () => {
      const r = await callRoute(() => null, 'post', '/api/questdb/test', { body: {} });
      expect(r.status).toBe(400);
    });

    it.each([
      ['not a URL', 'invalid URL'],
      ['ftp://questdb.local', 'unsupported URL scheme'],
      [
        'http://operator:secret@questdb.local:9000',
        'QuestDB base URL must not include credentials',
      ],
      [
        'http://questdb.local:9000?token=secret',
        'QuestDB base URL must not include a query string or fragment',
      ],
      [
        'http://questdb.local:9000#fragment',
        'QuestDB base URL must not include a query string or fragment',
      ],
    ])('rejects unsupported QuestDB base URL %s', async (url, error) => {
      const r = await callRoute(() => null, 'post', '/api/questdb/test', { body: { url } });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ ok: false, error });
    });

    it('returns ok:true when QuestDB probe succeeds against the saved url', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ columns: [], dataset: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        ),
      );
      const rt = makeRuntime('http://qdb:9000');
      const r = await callRoute(() => rt, 'post', '/api/questdb/test', { body: {} });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ok: true, url: 'http://qdb:9000' });
    });

    it('uses the url from the request body if provided', async () => {
      const fetchMock = vi.fn(
        async (..._args: unknown[]) =>
          new Response(JSON.stringify({ columns: [], dataset: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const rt = makeRuntime('http://saved:9000');
      const r = await callRoute(() => rt, 'post', '/api/questdb/test', {
        body: { url: 'http://override:9000' },
      });
      expect((r.body as { url: string }).url).toBe('http://override:9000');
      const calledWith = String(fetchMock.mock.calls[0]?.[0] ?? '');
      expect(calledWith.startsWith('http://override:9000/')).toBe(true);
    });

    it('returns ok:false when QuestDB probe fails', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('boom', { status: 500 })),
      );
      const rt = makeRuntime('http://qdb:9000');
      const r = await callRoute(() => rt, 'post', '/api/questdb/test', { body: {} });
      expect(r.status).toBe(200);
      const body = r.body as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      // Every ok:false response carries an error string, including the
      // reachable-but-wrong-answer probe (HTTP 200 with a falsy result).
      expect(typeof body.error).toBe('string');
    });

    it('does not follow QuestDB probe redirects', async () => {
      const fetchMock = vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) =>
          new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9000' } }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const rt = makeRuntime('http://qdb:9000');

      const r = await callRoute(() => rt, 'post', '/api/questdb/test', { body: {} });

      const [, requestInit] = fetchMock.mock.calls[0] ?? [];
      expect(requestInit?.redirect).toBe('error');
      expect(r.body).toMatchObject({ ok: false });
    });

    it('returns a generic error for an invalid QuestDB response body', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('<html>private response</html>', { status: 200 })),
      );
      const rt = makeRuntime('http://qdb:9000');

      const r = await callRoute(() => rt, 'post', '/api/questdb/test', { body: {} });

      expect(r.status).toBe(502);
      expect(r.body).toEqual({
        ok: false,
        url: 'http://qdb:9000',
        error: 'QuestDB is unreachable or returned an invalid response',
      });
      expect(JSON.stringify(r.body)).not.toContain('private response');
    });
  });

  describe('/api/influxdb/test handler', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const makeRuntime = (): PluginRuntime =>
      makePluginRuntime({
        cfg: {
          history: {
            source: 'influxdb',
            influxdb: {
              version: '2',
              url: 'http://saved-influx:8086',
              database: 'saved-db',
              username: 'saved-user',
              password: 'saved-token',
            },
          },
        },
      });

    const stubInfluxProbe = (): {
      fetchMock: Mock<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>;
      routes: RecordedRoute[];
    } => {
      // Every case below varies only the request body, so the fetch stub that
      // answers with a result set and the routes registered against the saved
      // runtime are written once.
      const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
        jsonResponse(200, { results: [{}] }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const { router, routes } = makeRecordingRouter();
      registerApiRoutes(router, makeRuntime);
      return { fetchMock, routes };
    };

    it('requires both a URL and database when no saved configuration exists', async () => {
      const r = await callRoute(() => null, 'post', '/api/influxdb/test', {
        body: { url: 'http://influx:8086' },
      });

      expect(r.status).toBe(400);
      expect(r.body).toEqual({
        ok: false,
        error: 'an InfluxDB URL and database are required',
      });
    });

    it.each([
      [{ url: 'not a URL', database: 'signalk' }, 'invalid URL'],
      [{ url: 'ftp://influx.local', database: 'signalk' }, 'unsupported URL scheme'],
      [
        { url: 'http://operator:secret@influx.local:8086', database: 'signalk' },
        'InfluxDB base URL must not include credentials',
      ],
      [
        { url: 'http://influx.local:8086?token=secret', database: 'signalk' },
        'InfluxDB base URL must not include a query string or fragment',
      ],
      [
        { url: 'http://influx.local:8086', database: 'signalk', version: '3' },
        'unsupported InfluxDB version',
      ],
    ])('rejects invalid InfluxDB settings %#', async (body, error) => {
      const r = await callRoute(() => null, 'post', '/api/influxdb/test', { body });

      expect(r.status).toBe(400);
      expect(r.body).toEqual({ ok: false, error });
    });

    it('probes saved settings with Basic auth and never returns credentials', async () => {
      const { fetchMock, routes } = stubInfluxProbe();

      const r = await call(routes, 'post', '/api/influxdb/test', { body: {} });

      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        ok: true,
        url: 'http://saved-influx:8086',
        database: 'saved-db',
        version: '2',
      });
      expect(JSON.stringify(r.body)).not.toContain('saved-user');
      expect(JSON.stringify(r.body)).not.toContain('saved-token');
      const [rawUrl, requestInit] = fetchMock.mock.calls[0] ?? [];
      expect(String(rawUrl)).not.toContain('saved-token');
      expect(new Headers(requestInit?.headers).get('authorization')).toBe(
        `Basic ${Buffer.from('saved-user:saved-token').toString('base64')}`,
      );
      expect(requestInit?.redirect).toBe('error');
    });

    it('does not send the saved credentials to a URL the request overrode', async () => {
      // Overriding the URL alone used to inherit the saved username and
      // password, which turns one admin-authenticated probe into "post the
      // vessel's InfluxDB token to a host of my choosing". The admin gate keeps
      // that away from an unauthenticated caller; it should not be within reach
      // of an authenticated one either.
      const { fetchMock, routes } = stubInfluxProbe();

      const r = await call(routes, 'post', '/api/influxdb/test', {
        body: { url: 'http://attacker.example:8086' },
      });

      expect(r.status).toBe(200);
      const [rawUrl, requestInit] = fetchMock.mock.calls[0] ?? [];
      expect(String(rawUrl)).toContain('attacker.example');
      expect(String(rawUrl)).not.toContain('saved-token');
      expect(new Headers(requestInit?.headers).get('authorization')).toBeNull();
    });

    it('still sends the saved credentials when the request names the saved URL', async () => {
      // Re-probing the configured host from the panel, with the URL echoed back
      // in the body, must keep working without the operator retyping the token.
      const { fetchMock, routes } = stubInfluxProbe();

      await call(routes, 'post', '/api/influxdb/test', {
        body: { url: 'http://saved-influx:8086/' },
      });

      const [, requestInit] = fetchMock.mock.calls[0] ?? [];
      expect(new Headers(requestInit?.headers).get('authorization')).toBe(
        `Basic ${Buffer.from('saved-user:saved-token').toString('base64')}`,
      );
    });

    it('uses request settings instead of the saved settings', async () => {
      const { fetchMock, routes } = stubInfluxProbe();

      const r = await call(routes, 'post', '/api/influxdb/test', {
        body: {
          version: '1',
          url: 'http://override-influx:8086',
          database: 'override-db',
          username: '',
          password: '',
        },
      });

      expect(r.body).toEqual({
        ok: true,
        url: 'http://override-influx:8086',
        database: 'override-db',
        version: '1',
      });
      const request = new URL(String(fetchMock.mock.calls[0]?.[0]));
      expect(request.origin).toBe('http://override-influx:8086');
      expect(request.searchParams.get('db')).toBe('override-db');
    });

    it('returns a generic error without response content or credentials', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ results: [{ error: 'private database detail' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        ),
      );
      const { router, routes } = makeRecordingRouter();
      registerApiRoutes(router, makeRuntime);

      const r = await call(routes, 'post', '/api/influxdb/test', { body: {} });

      expect(r.status).toBe(502);
      expect(r.body).toEqual({
        ok: false,
        url: 'http://saved-influx:8086',
        database: 'saved-db',
        version: '2',
        error: 'InfluxDB is unreachable or returned an invalid response',
      });
      expect(JSON.stringify(r.body)).not.toContain('private database detail');
      expect(JSON.stringify(r.body)).not.toContain('saved-token');
    });
  });
});
