import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteRequest, RouteResponse, RouterLike } from '../src/core/api.js';
import { RollingBuffer } from '../src/core/buffer.js';
import { CronScheduler } from '../src/core/cronScheduler.js';
import { QuestDBClient } from '../src/core/questdb.js';
import { TriggerRouter } from '../src/core/triggerRouter.js';
import createPlugin from '../src/index.js';
import { cleanupTmpDir, type MockApp, makeMockApp, makeTmpDir } from './_mocks.js';

describe('plugin lifecycle', () => {
  let dir: string;
  let app: MockApp;
  beforeEach(async () => {
    dir = await makeTmpDir();
    app = makeMockApp(dir);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await cleanupTmpDir(dir);
  });

  it('loads but stays inert when apiKey is missing', () => {
    const plugin = createPlugin(app as never);
    plugin.start({}, () => {});
    expect(app.statusMessages.at(-1)).toMatch(/No OpenRouter API key configured/);
    expect(app.registeredPuts).toHaveLength(0);
  });

  it('reports "no engine or battery data yet" when neither domain has data, and still sets up rescan', async () => {
    app.availablePaths = ['environment.water.temperature'];
    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    expect(app.statusMessages.some((m) => m.includes('no engine or battery data yet'))).toBe(true);
    expect(app.registeredPuts.length).toBeGreaterThan(0);
  });

  it.each(['.', '..'])('falls back to the default report log for a %s filename', async (name) => {
    // Both satisfy basename(x) === x, so both used to pass the guard, and
    // neither names a file: every append would fail with EISDIR, and the
    // reports route would answer 500 instead of an empty history.
    const plugin = createPlugin(app as never);
    const routes = new Map<string, (req: RouteRequest, res: RouteResponse) => unknown>();
    plugin.registerWithRouter({
      get: (path, handler) => routes.set(path, handler),
      post: (path, handler) => routes.set(path, handler),
    });
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, output: { logFilename: name } } as never,
      () => {},
    );
    await plugin._whenReady();
    let code = 200;
    let payload: unknown;
    const res: RouteResponse = {
      status(c) {
        code = c;
        return res;
      },
      json(body) {
        payload = body;
        return res;
      },
      send() {
        return res;
      },
    };
    await routes.get('/api/analyzers/:id/reports')?.({ params: { id: 'health' } }, res);
    expect(code).toBe(200);
    expect(payload).toMatchObject({ ok: true, reports: [] });
    await plugin.stop();
  });

  it('subscribes to discovered engine RPM paths and registers PUT handler', () => {
    app.availablePaths = ['propulsion.port.revolutions', 'propulsion.starboard.revolutions'];
    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    expect(app.buses.has('propulsion.port.revolutions')).toBe(true);
    expect(app.buses.has('propulsion.starboard.revolutions')).toBe(true);
    expect(
      app.registeredPuts.some(
        (r) =>
          r.path === 'plugins.openrouter-companion.maintenance.run' && r.context === 'vessels.self',
      ),
    ).toBe(true);
  });

  it('subscribes to discovered bank paths and registers health PUT handler', () => {
    app.availablePaths = [
      'electrical.batteries.house.voltage',
      'electrical.batteries.house.current',
      'electrical.batteries.house.capacity.stateOfCharge',
      'electrical.batteries.starter.voltage',
    ];
    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    expect(app.buses.has('electrical.batteries.house.voltage')).toBe(true);
    expect(app.buses.has('electrical.batteries.house.capacity.stateOfCharge')).toBe(true);
    expect(app.buses.has('electrical.batteries.starter.voltage')).toBe(true);
    expect(
      app.registeredPuts.some(
        (r) => r.path === 'plugins.openrouter-companion.health.run' && r.context === 'vessels.self',
      ),
    ).toBe(true);
  });

  it('subscribes to both engine and battery paths when both domains are present', () => {
    app.availablePaths = ['propulsion.port.revolutions', 'electrical.batteries.house.voltage'];
    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    expect(app.buses.has('propulsion.port.revolutions')).toBe(true);
    expect(app.buses.has('electrical.batteries.house.voltage')).toBe(true);
  });

  it('drains subscriptions on stop()', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    const beforeListeners = app.buses.get('propulsion.port.revolutions')?.listenerCount();
    expect(beforeListeners).toBeGreaterThan(0);
    await plugin.stop();
    expect(app.buses.get('propulsion.port.revolutions')?.listenerCount()).toBe(0);
  });

  it('supports a start/stop/start cycle', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    const firstPutCount = app.registeredPuts.length;
    expect(firstPutCount).toBeGreaterThan(0);
    await plugin.stop();
    expect(app.buses.get('propulsion.port.revolutions')?.listenerCount()).toBe(0);

    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    expect(app.buses.get('propulsion.port.revolutions')?.listenerCount()).toBeGreaterThan(0);
    expect(app.registeredPuts.length).toBe(firstPutCount * 2);
    await plugin.stop();
    expect(app.buses.get('propulsion.port.revolutions')?.listenerCount()).toBe(0);
  });

  it('does not resurrect the runtime when stop() races the deferred router init', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    const plugin = createPlugin(app as never);

    // Capture the REST route handlers so the runtime can be probed via the
    // /api/status route, which is the only externally visible surface of the
    // module-private `runtime` snapshot.
    const routes = new Map<string, (req: RouteRequest, res: RouteResponse) => unknown>();
    const mockRouter: RouterLike = {
      get: (path, handler) => routes.set(path, handler),
      post: (path, handler) => routes.set(path, handler),
    };
    plugin.registerWithRouter(mockRouter);

    // QuestDB disabled so the probe resolves immediately; the budget load is
    // the in-flight async work the deferred init awaits. start() returns
    // synchronously, then stop() runs before that init resolves.
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, questdb: { enabled: false } } as never,
      () => {},
    );
    await plugin.stop();
    // whenReady resolves once the deferred init has run (it calls signalReady
    // on both the abort-skip path and the normal path).
    await plugin._whenReady();

    const statusHandler = routes.get('/api/status');
    expect(statusHandler).toBeDefined();
    let statusCode = 0;
    const res: RouteResponse = {
      status(code) {
        statusCode = code;
        return res;
      },
      json() {
        return res;
      },
      send() {
        return res;
      },
    };
    statusHandler?.({}, res);
    // A plugin stopped mid-startup must report 503, not serve a runtime that a
    // late deferred-init resolve resurrected.
    expect(statusCode).toBe(503);
  });

  it('registers one cron job per unique (pattern, timezone) pair, not per analyzer', async () => {
    // Defaults: health + liveness both cron '0 8 * * *', aging '0 8 1 * *',
    // drift '0 8 * * 0'. Four cron-enabled analyzers but only three unique
    // patterns; the router dispatches cron by pattern and fans out to every
    // matching analyzer, so a job per analyzer would double-run the shared
    // schedule.
    const registerSpy = vi.spyOn(CronScheduler.prototype, 'register');
    const plugin = createPlugin(app as never);
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, questdb: { enabled: false } } as never,
      () => {},
    );
    await plugin._whenReady();

    const patterns = registerSpy.mock.calls.map((c) => c[0]);
    expect(patterns).toHaveLength(3);
    expect(new Set(patterns)).toEqual(new Set(['0 8 * * *', '0 8 1 * *', '0 8 * * 0']));

    registerSpy.mockRestore();
    await plugin.stop();
  });

  it('passes each analyzer cron timezone through to the scheduler', async () => {
    const registerSpy = vi.spyOn(CronScheduler.prototype, 'register');
    const plugin = createPlugin(app as never);
    plugin.start(
      {
        openrouter: { apiKey: 'sk-x' },
        questdb: { enabled: false },
        analyzers: { drift: { triggers: { cron: { timezone: 'America/New_York' } } } },
      } as never,
      () => {},
    );
    await plugin._whenReady();

    const driftCall = registerSpy.mock.calls.find((c) => c[0] === '0 8 * * 0');
    expect(driftCall?.[2]).toBe('America/New_York');
    // Analyzers without a configured timezone register with no override.
    const healthCall = registerSpy.mock.calls.find((c) => c[0] === '0 8 * * *');
    expect(healthCall?.[2]).toBeUndefined();

    registerSpy.mockRestore();
    await plugin.stop();
  });

  it('subscribes to a watched path that appears after start, via the rescan', async () => {
    vi.useFakeTimers();
    // Noon: no default cron ('0 8 * * *' etc.) fires within the advance below.
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
    app.availablePaths = ['propulsion.port.revolutions'];
    const plugin = createPlugin(app as never);
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, questdb: { enabled: false } } as never,
      () => {},
    );
    await plugin._whenReady();
    expect(app.buses.has('electrical.alternators.1.voltage')).toBe(false);

    // An alternator comes online after start(); the 60s rescan must pick it
    // up. Before the fix only new battery banks were re-subscribed.
    app.availablePaths = ['propulsion.port.revolutions', 'electrical.alternators.1.voltage'];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(app.buses.has('electrical.alternators.1.voltage')).toBe(true);

    await plugin.stop();
  });

  it('feeds the detector from a buffered extra RPM path without buffering it twice', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
    const record = vi.spyOn(RollingBuffer.prototype, 'record');
    const rpm = 'propulsion.port.revolutions';
    const plugin = createPlugin(app as never);
    plugin.start(
      {
        openrouter: { apiKey: 'sk-x' },
        questdb: { enabled: false },
        analyzers: { maintenance: { extraWatchedPaths: [rpm] } },
      } as never,
      () => {},
    );
    await plugin._whenReady();
    expect(app.busFor(rpm).listenerCount()).toBe(1);

    // The engine starts after the plugin, so the rescan discovers it on a
    // path the operator's extra already buffers.
    app.availablePaths = [rpm];
    await vi.advanceTimersByTimeAsync(60_000);
    expect(app.busFor(rpm).listenerCount()).toBe(2);

    record.mockClear();
    app.busFor(rpm).push({ value: 12, $source: 'n2k.1' });
    expect(record.mock.calls.filter(([path]) => path === rpm)).toHaveLength(1);

    await plugin.stop();
  });

  it('recovers an unavailable history source and exposes it through status', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
    const probeSpy = vi
      .spyOn(QuestDBClient.prototype, 'probe')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const setHistorySpy = vi.spyOn(TriggerRouter.prototype, 'setHistory');
    const routes = new Map<string, (req: RouteRequest, res: RouteResponse) => unknown>();
    const plugin = createPlugin(app as never);
    plugin.registerWithRouter({
      get: (path, handler) => routes.set(path, handler),
      post: (path, handler) => routes.set(path, handler),
    });
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, history: { source: 'questdb' } } as never,
      () => {},
    );
    await plugin._whenReady();

    const readStatus = (): { code: number; body: unknown } => {
      let code = 200;
      let body: unknown;
      const res: RouteResponse = {
        status(value) {
          code = value;
          return res;
        },
        json(value) {
          body = value;
          return res;
        },
        send(value) {
          body = value;
          return res;
        },
      };
      routes.get('/api/status')?.({}, res);
      return { code, body };
    };

    expect(readStatus()).toMatchObject({
      code: 200,
      body: { history: { source: 'questdb', reachable: false } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeSpy).toHaveBeenCalledTimes(2);
    expect(setHistorySpy).toHaveBeenCalledWith(expect.any(QuestDBClient));
    expect(readStatus()).toMatchObject({
      code: 200,
      body: { history: { source: 'questdb', reachable: true } },
    });

    await plugin.stop();
  });

  it('detaches and restores native history as the server provider changes', async () => {
    vi.useFakeTimers();
    let registered = true;
    const getHistoryApi = vi.fn(async () => {
      if (!registered) throw new Error('No default provider');
      return { getPaths: async () => [], getValues: vi.fn(), getContexts: vi.fn() };
    });
    const plugin = createPlugin(Object.assign(app, { getHistoryApi }) as never);
    const attach = vi.spyOn(TriggerRouter.prototype, 'setHistory');
    const routes = new Map<string, (req: RouteRequest, res: RouteResponse) => unknown>();
    plugin.registerWithRouter({
      get: (path, handler) => routes.set(path, handler),
      post: () => {},
    });
    const checkStatus = (reachable: boolean) => {
      const json = vi.fn();
      routes.get('/api/status')?.({}, { json, status: vi.fn(), send: vi.fn() });
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ history: { source: 'signalk', reachable } }),
      );
    };
    plugin.start(
      { openrouter: { localOnly: true }, history: { source: 'signalk' } } as never,
      () => {},
    );
    try {
      await plugin._whenReady();
      checkStatus(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attach).toHaveBeenCalledTimes(1);
      registered = false;
      await vi.advanceTimersByTimeAsync(60_000);
      checkStatus(false);
      expect(attach).toHaveBeenLastCalledWith(null);
      registered = true;
      await vi.advanceTimersByTimeAsync(60_000);
      checkStatus(true);
      expect(attach).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'signalk' }));
    } finally {
      await plugin.stop();
    }
    const calls = getHistoryApi.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getHistoryApi).toHaveBeenCalledTimes(calls);
  });

  it('does not reconnect history after stop wins a recovery-probe race', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
    let resolveRecovery: (reachable: boolean) => void = () => {};
    const recovery = new Promise<boolean>((resolve) => {
      resolveRecovery = resolve;
    });
    const probeSpy = vi
      .spyOn(QuestDBClient.prototype, 'probe')
      .mockResolvedValueOnce(false)
      .mockReturnValueOnce(recovery);
    const setHistorySpy = vi.spyOn(TriggerRouter.prototype, 'setHistory');
    const routes = new Map<string, (req: RouteRequest, res: RouteResponse) => unknown>();
    const plugin = createPlugin(app as never);
    plugin.registerWithRouter({
      get: (path, handler) => routes.set(path, handler),
      post: (path, handler) => routes.set(path, handler),
    });
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, history: { source: 'questdb' } } as never,
      () => {},
    );
    await plugin._whenReady();
    // Startup attaches whatever the first probe answered (null here, the
    // source was unreachable). This case is about the recovery probe that
    // settles after stop, so only calls from here on matter.
    setHistorySpy.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeSpy).toHaveBeenCalledTimes(2);

    await plugin.stop();
    resolveRecovery(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(setHistorySpy).not.toHaveBeenCalled();
    let statusCode = 200;
    const res: RouteResponse = {
      status(code) {
        statusCode = code;
        return res;
      },
      json() {
        return res;
      },
      send() {
        return res;
      },
    };
    routes.get('/api/status')?.({}, res);
    expect(statusCode).toBe(503);
  });

  it('binds each cron job to only its own (pattern, timezone) analyzers', async () => {
    // health and liveness both default to cron '0 8 * * *'. Give them
    // distinct timezones so the (pattern, timezone) dedup yields two jobs on
    // the same pattern. Each job must fire only its own analyzer; a job that
    // dispatched by pattern would fan out to both and double-spend the budget.
    const registerSpy = vi.spyOn(CronScheduler.prototype, 'register');
    const runByIdSpy = vi.spyOn(TriggerRouter.prototype, 'runById').mockResolvedValue('reported');
    const plugin = createPlugin(app as never);
    plugin.start(
      {
        openrouter: { apiKey: 'sk-x' },
        questdb: { enabled: false },
        analyzers: {
          health: { triggers: { cron: { timezone: 'UTC' } } },
          liveness: { triggers: { cron: { timezone: 'America/New_York' } } },
        },
      } as never,
      () => {},
    );
    await plugin._whenReady();

    const dailyJobs = registerSpy.mock.calls.filter((c) => c[0] === '0 8 * * *');
    expect(dailyJobs).toHaveLength(2);
    const utcJob = dailyJobs.find((c) => c[2] === 'UTC');
    const nyJob = dailyJobs.find((c) => c[2] === 'America/New_York');
    expect(utcJob).toBeDefined();
    expect(nyJob).toBeDefined();
    if (!utcJob || !nyJob) throw new Error('Expected both timezone-specific cron jobs.');

    (utcJob[1] as () => void)();
    expect(runByIdSpy.mock.calls.map((c) => c[0])).toEqual(['health']);

    runByIdSpy.mockClear();
    (nyJob[1] as () => void)();
    expect(runByIdSpy.mock.calls.map((c) => c[0])).toEqual(['liveness']);

    registerSpy.mockRestore();
    runByIdSpy.mockRestore();
    await plugin.stop();
  });

  it('resolves whenReady and reports an error when start() throws synchronously', async () => {
    app.streambundle.getAvailablePaths = () => {
      throw new Error('discovery boom');
    };
    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    // The synchronous failure must still resolve readyPromise; otherwise
    // whenReady() hangs forever.
    await plugin._whenReady();
    expect(app.errorMessages.some((m) => m.includes('discovery boom'))).toBe(true);
  });

  it('invokes the PUT handler callback with state COMPLETED', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    // Stub global fetch so the OpenRouter call inside the dispatch doesn't hit the network.
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'ok' } }],
            model: 'm',
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    // Wait for the router to be wired before invoking the PUT handler;
    // otherwise getRouter() returns null and the callback fires FAILED.
    await plugin._whenReady();
    const put = app.registeredPuts.find(
      (r) => r.path === 'plugins.openrouter-companion.maintenance.run',
    );
    expect(put).toBeDefined();
    if (!put) throw new Error('Expected the maintenance PUT handler.');

    const cb = vi.fn();
    const sync = (put.handler as (...args: unknown[]) => unknown)(
      'vessels.self',
      'plugins.openrouter-companion.maintenance.run',
      { reason: 'manual' },
      cb,
    );
    expect(sync).toEqual({ state: 'PENDING' });

    await vi.waitFor(() => expect(cb).toHaveBeenCalled(), { timeout: 2000 });
    const arg = cb.mock.calls[0]?.[0] as { state: string };
    expect(arg.state).toBe('COMPLETED');

    vi.unstubAllGlobals();
    await plugin.stop();
  });

  it('returns COMPLETED 503 synchronously before the router is ready (no PENDING ack)', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    const plugin = createPlugin(app as never);
    // Do NOT await _whenReady: the PUT handler is registered synchronously in
    // start(), but activeRouter is only set by the deferred init, so invoking it
    // now exercises the not-ready guard. questdb is disabled so the deferred
    // init does not probe the network.
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, questdb: { enabled: false } } as never,
      () => {},
    );
    const put = app.registeredPuts.find(
      (r) => r.path === 'plugins.openrouter-companion.maintenance.run',
    );
    expect(put).toBeDefined();
    if (!put) throw new Error('Expected the maintenance PUT handler.');

    const cb = vi.fn();
    const sync = (put.handler as (...args: unknown[]) => unknown)(
      'vessels.self',
      'plugins.openrouter-companion.maintenance.run',
      { reason: 'manual' },
      cb,
    ) as { state: string; statusCode?: number; message?: string };
    // The not-ready guard resolves synchronously with a terminal result, rather
    // than returning PENDING and acking via cb: a PENDING return plus a 503 cb
    // would have SK surface a 503 carrying a PENDING state and a result href
    // that never completes. The cb must not be called.
    expect(sync.state).toBe('COMPLETED');
    expect(sync.statusCode).toBe(503);
    expect(sync.message).toMatch(/not fully started/);
    expect(cb).not.toHaveBeenCalled();

    // Let the deferred init settle so stop() tears down a fully-wired runtime.
    await plugin._whenReady();
    await plugin.stop();
  });

  it('invokes the PUT handler callback with FAILED 500 when dispatch throws', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    const dispatchSpy = vi
      .spyOn(TriggerRouter.prototype, 'dispatch')
      .mockRejectedValue(new Error('dispatch boom'));
    const plugin = createPlugin(app as never);
    plugin.start(
      { openrouter: { apiKey: 'sk-x' }, questdb: { enabled: false } } as never,
      () => {},
    );
    // Wait for the router so the handler reaches dispatch rather than the
    // not-ready guard.
    await plugin._whenReady();
    const put = app.registeredPuts.find(
      (r) => r.path === 'plugins.openrouter-companion.maintenance.run',
    );
    expect(put).toBeDefined();
    if (!put) throw new Error('Expected the maintenance PUT handler.');

    const cb = vi.fn();
    const sync = (put.handler as (...args: unknown[]) => unknown)(
      'vessels.self',
      'plugins.openrouter-companion.maintenance.run',
      { reason: 'manual' },
      cb,
    );
    expect(sync).toEqual({ state: 'PENDING' });
    await vi.waitFor(() => expect(cb).toHaveBeenCalled(), { timeout: 2000 });
    // The acked guard means the rejected dispatch produces exactly one callback.
    expect(cb).toHaveBeenCalledTimes(1);
    const arg = cb.mock.calls[0]?.[0] as {
      state: string;
      statusCode?: number;
      message?: string;
    };
    expect(arg.state).toBe('FAILED');
    expect(arg.statusCode).toBe(500);
    expect(arg.message).toMatch(/dispatch boom/);

    dispatchSpy.mockRestore();
    await plugin.stop();
  });
});
