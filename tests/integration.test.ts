import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuestDBClient } from '../src/core/questdb.js';
import createPlugin from '../src/index.js';
import {
  cleanupTmpDir,
  firstNotificationValue,
  type MockApp,
  makeMockApp,
  makeTmpDir,
} from './_mocks.js';

function lastLine(jsonl: string): string {
  const line = jsonl.trim().split('\n').at(-1);
  if (!line) throw new Error('empty JSONL');
  return line;
}

// The publisher hands the notification to Signal K before it appends the JSONL
// entry, so a published delta does not mean the log line is on disk yet.
function lastLogEntry(dir: string): Promise<Record<string, unknown>> {
  return vi.waitFor(
    async () => {
      const jsonl = await readFile(join(dir, 'reports.jsonl'), 'utf-8');
      return JSON.parse(lastLine(jsonl)) as Record<string, unknown>;
    },
    { timeout: 2000 },
  );
}

describe('integration: engine session -> report', () => {
  let dir: string;
  let app: MockApp;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(async () => {
    dir = await makeTmpDir();
    app = makeMockApp(dir);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await cleanupTmpDir(dir);
  });

  it('produces a notification and JSONL entry after a simulated engine stop', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    app.setSelfPath('notifications.propulsion.port', {
      lowOilPressure: { value: { state: 'normal', message: 'OK' } },
    });
    app.setSelfPath('electrical.batteries', {
      house: { voltage: { value: 13.6, meta: { units: 'V' } } },
    });
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('localhost:9000')) {
        return new Response(JSON.stringify({ columns: [], dataset: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Engine session completed without anomalies.' } }],
          model: 'anthropic/claude-haiku-4.5',
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});

    await plugin._whenReady();

    const bus = app.busFor<{ value: number; timestamp: string; $source: string }>(
      'propulsion.port.revolutions',
    );
    const t0 = Date.now();
    bus.push({ value: 10, timestamp: new Date(t0).toISOString(), $source: 's1' });
    bus.push({ value: 10, timestamp: new Date(t0 + 6000).toISOString(), $source: 's1' });
    bus.push({ value: 10, timestamp: new Date(t0 + 60_000).toISOString(), $source: 's1' });
    bus.push({ value: 0, timestamp: new Date(t0 + 65_000).toISOString(), $source: 's1' });
    bus.push({ value: 0, timestamp: new Date(t0 + 76_000).toISOString(), $source: 's1' });

    await vi.waitFor(() => expect(app.published.length).toBeGreaterThan(0), { timeout: 2000 });

    const v = firstNotificationValue(app.published.at(-1)?.delta);
    expect(v.path).toBe('notifications.openrouter-companion.maintenance.report');
    // Reports use 'nominal' (informational) per SK 1.8.2;
    // `signalk-nmea2000-emitter-cannon` does not emit a PGN 126983 alert for
    // nominal-state notifications.
    expect(v.state).toBe('nominal');
    expect(v.message).toContain('Engine session');

    const entry = await lastLogEntry(dir);
    expect(entry.analyzer).toBe('maintenance');
    expect(entry.engineId).toBe('port');

    await plugin.stop();
  });

  it('publishes a warn notification and logs failure when OpenRouter returns 503', async () => {
    app.availablePaths = ['propulsion.port.revolutions'];
    app.setSelfPath('notifications.propulsion.port', {
      lowOilPressure: { value: { state: 'normal', message: 'OK' } },
    });
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('localhost:9000')) {
        return new Response(JSON.stringify({ columns: [], dataset: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { code: 503, message: 'unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    });

    const plugin = createPlugin(app as never);
    plugin.start(
      {
        openrouter: { apiKey: 'sk-x', requestTimeoutMs: 5000 },
      } as never,
      () => {},
    );

    await plugin._whenReady();

    const bus = app.busFor<{ value: number; timestamp: string; $source: string }>(
      'propulsion.port.revolutions',
    );
    const t0 = Date.now();
    bus.push({ value: 10, timestamp: new Date(t0).toISOString(), $source: 's1' });
    bus.push({ value: 10, timestamp: new Date(t0 + 6000).toISOString(), $source: 's1' });
    bus.push({ value: 10, timestamp: new Date(t0 + 60_000).toISOString(), $source: 's1' });
    bus.push({ value: 0, timestamp: new Date(t0 + 65_000).toISOString(), $source: 's1' });
    bus.push({ value: 0, timestamp: new Date(t0 + 76_000).toISOString(), $source: 's1' });

    await vi.waitFor(() => expect(app.published.length).toBeGreaterThan(0), { timeout: 30_000 });

    const v = firstNotificationValue(app.published.at(-1)?.delta);
    expect(v.state).toBe('warn');
    expect(v.message).toContain('report unavailable');

    const entry = await lastLogEntry(dir);
    expect(entry.analyzer).toBe('maintenance');
    expect(typeof entry.failure).toBe('string');

    await plugin.stop();
  }, 35_000);

  it('produces an alert notification when a bank drops below low-SoC threshold', async () => {
    app.availablePaths = [
      'electrical.batteries.house.voltage',
      'electrical.batteries.house.capacity.stateOfCharge',
    ];
    app.setSelfPath('electrical.batteries', {
      house: { voltage: { value: 12.2 }, capacity: { stateOfCharge: { value: 0.25 } } },
    });
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes('localhost:9000')) {
        return new Response(JSON.stringify({ columns: [], dataset: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [
            { message: { content: 'House bank dropped to 25%. Investigate house loads.' } },
          ],
          model: 'anthropic/claude-haiku-4.5',
          usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});

    await plugin._whenReady();

    const bus = app.busFor<{ value: number; timestamp: string; $source: string }>(
      'electrical.batteries.house.capacity.stateOfCharge',
    );
    bus.push({ value: 0.5, timestamp: new Date().toISOString(), $source: 'bms' });
    bus.push({ value: 0.25, timestamp: new Date().toISOString(), $source: 'bms' });

    const isHouseLowSocAlert = (delta: unknown) =>
      firstNotificationValue(delta).path === 'notifications.electrical.batteries.house.lowSoc';

    await vi.waitFor(
      () => expect(app.published.find((p) => isHouseLowSocAlert(p.delta))).toBeDefined(),
      { timeout: 2000 },
    );

    const alertDelta = app.published.find((p) => isHouseLowSocAlert(p.delta));
    const v = firstNotificationValue(alertDelta?.delta);
    expect(v.state).toBe('alert');
    expect(v.message).toContain('25%');

    await vi.waitFor(async () => {
      const entry = await lastLogEntry(dir);
      expect(entry.analyzer).toBe('alerts');
      expect(entry.report).toContain('Investigate house loads');
    });
    expect(app.published.filter((p) => isHouseLowSocAlert(p.delta))).toHaveLength(1);

    // Nothing maintains the alert once the plugin is off, so stop() clears it.
    await plugin.stop();
    const last = firstNotificationValue(app.published.at(-1)?.delta);
    expect(last.path).toBe('notifications.electrical.batteries.house.lowSoc');
    expect(last.state).toBe('normal');
  });

  it('raises a battery alert while the history probe is still outstanding', async () => {
    // A configured history host that accepts the connection and never answers
    // holds its probe for the provider's full 30-second timeout. The router
    // used to wait on that probe, so every battery and engine event in the
    // window was dropped, and a low-SoC crossing does not come back: the
    // monitor has already flipped the bank's flag. Signal K restarts the
    // plugin on every config save, so the window reopened on every save.
    app.availablePaths = [
      'electrical.batteries.house.voltage',
      'electrical.batteries.house.capacity.stateOfCharge',
    ];
    app.setSelfPath('electrical.batteries', {
      house: { voltage: { value: 12.2 }, capacity: { stateOfCharge: { value: 0.25 } } },
    });
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'House bank dropped to 25%.' } }],
            model: 'anthropic/claude-haiku-4.5',
            usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const probe = vi
      .spyOn(QuestDBClient.prototype, 'probe')
      .mockReturnValue(new Promise<boolean>(() => {}));

    const plugin = createPlugin(app as never);
    plugin.start({ openrouter: { apiKey: 'sk-x' } } as never, () => {});
    // Deliberately no _whenReady: the probe never settles, which is the case
    // under test. The crossing is pushed immediately, in the window where the
    // deferred init has not finished.
    const bus = app.busFor<{ value: number; timestamp: string; $source: string }>(
      'electrical.batteries.house.capacity.stateOfCharge',
    );
    bus.push({ value: 0.5, timestamp: new Date().toISOString(), $source: 'bms' });
    bus.push({ value: 0.25, timestamp: new Date().toISOString(), $source: 'bms' });

    const alert = () =>
      app.published.find(
        (p) =>
          firstNotificationValue(p.delta).path ===
          'notifications.electrical.batteries.house.lowSoc',
      );
    await vi.waitFor(() => expect(alert()).toBeDefined(), { timeout: 2000 });
    expect(firstNotificationValue(alert()?.delta).state).toBe('alert');
    expect(probe).toHaveBeenCalled();

    await plugin.stop();
  });
});
