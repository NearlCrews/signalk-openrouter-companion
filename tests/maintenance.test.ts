import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TriggerCtx } from '../src/analyzers/Analyzer.js';
import { MaintenanceAnalyzer } from '../src/analyzers/maintenance.js';
import type { BufferSummary } from '../src/core/buffer.js';
import { MAX_PROMPT_PATH_ROWS } from '../src/core/cfg.js';
import {
  cleanupTmpDir,
  type MockApp,
  makeBuffer,
  makeAnalyzerDeps as makeDeps,
  makeMockApp,
  makeTmpDir,
  makeTriggers,
} from './_mocks.js';

function engineStopCtx(durationSec: number, engineId = 'port'): TriggerCtx {
  const end = new Date('2026-05-10T10:00:00Z');
  const start = new Date(end.getTime() - durationSec * 1000);
  return {
    kind: 'engine-stop',
    firedAt: end,
    engineSession: { engineId, start, end, durationSec },
  };
}

describe('MaintenanceAnalyzer.collectContext', () => {
  let dir: string;
  let app: MockApp;
  beforeEach(async () => {
    dir = await makeTmpDir();
    app = makeMockApp(dir);
  });
  afterEach(async () => {
    await cleanupTmpDir(dir);
  });

  it('returns null when session is shorter than minSessionSeconds', async () => {
    const buf = makeBuffer();
    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ events: ['engine-stop'] }),
      minSessionSeconds: 60,
    });
    const r = await a.collectContext(engineStopCtx(30), makeDeps(app, buf));
    expect(r).toBeNull();
  });

  it('builds session telemetry summaries from the buffer', async () => {
    const buf = makeBuffer();
    const startMs = new Date('2026-05-10T09:00:00Z').getTime();
    const endMs = new Date('2026-05-10T10:00:00Z').getTime();
    buf.record('propulsion.port.revolutions', 12, startMs + 1000, 'n2k');
    buf.record('propulsion.port.revolutions', 18, startMs + 30_000, 'n2k');
    buf.record('propulsion.port.revolutions', 22, startMs + 60_000, 'n2k');
    buf.record('electrical.batteries.house.voltage', 13.6, endMs - 500, 'bms');

    app.setSelfPath('notifications.propulsion.port', {
      lowOilPressure: { value: { state: 'normal', message: 'OK' } },
      maintenanceNeeded: { value: { state: 'alert', message: 'Service due' } },
    });
    app.setSelfPath('electrical.batteries', {
      house: {
        voltage: { value: 13.6, meta: { units: 'V' } },
        current: { value: 0.5, meta: { units: 'A' } },
        capacity: {
          stateOfCharge: { value: 0.92, meta: { units: 'ratio' } },
          nominal: { value: 5_400_000, meta: { units: 'J' } },
        },
      },
    });

    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ events: ['engine-stop'] }),
      minSessionSeconds: 60,
    });
    const r = await a.collectContext(engineStopCtx(3600), makeDeps(app, buf));
    expect(r).not.toBeNull();
    expect(r?.session).toEqual({
      engineId: 'port',
      start: '2026-05-10T09:00:00.000Z',
      end: '2026-05-10T10:00:00.000Z',
      durationSec: 3600,
    });
    const telemetry = r?.telemetry as Record<string, { min: number; max: number; count: number }>;
    expect(telemetry['propulsion.port.revolutions']).toMatchObject({ min: 12, max: 22, count: 3 });
    expect(r?.engineNotifications).toEqual({
      lowOilPressure: { state: 'normal', message: 'OK' },
      maintenanceNeeded: { state: 'alert', message: 'Service due' },
    });
    expect(r?.batteries).toHaveLength(1);
    if (!r) throw new Error('expected maintenance input');
    const bank = r.batteries[0];
    if (!bank) throw new Error('expected at least one battery');
    expect(bank).toMatchObject({
      id: 'house',
      voltage: 13.6,
      current: 0.5,
      stateOfCharge: 0.92,
      nominalCapacityJ: 5_400_000,
    });
    // Voltage was recorded once during the session window, so summarize returns
    // a one-sample summary; SoC was never buffered, so it stays null.
    expect(bank.voltageSession).toMatchObject({ min: 13.6, max: 13.6, count: 1 });
    expect(bank.socSession).toBeNull();
  });

  it('includes extraWatchedPaths telemetry in the session report', async () => {
    const buf = makeBuffer();
    const startMs = new Date('2026-05-10T09:00:00Z').getTime();
    const endMs = new Date('2026-05-10T10:00:00Z').getTime();
    // A path outside WATCH_PREFIXES and the engine prefix: it only reaches the
    // report if the analyzer honors the extraWatchedPaths config.
    buf.record('environment.water.temperature', 290, startMs + 1000, 'sensor');
    buf.record('environment.water.temperature', 292, endMs - 1000, 'sensor');

    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ events: ['engine-stop'] }),
      minSessionSeconds: 60,
      extraWatchedPaths: ['environment.water.temperature'],
    });
    const r = await a.collectContext(engineStopCtx(3600), makeDeps(app, buf));
    expect(r).not.toBeNull();
    const telemetry = r?.telemetry as Record<string, { count: number }>;
    expect(telemetry['environment.water.temperature']).toMatchObject({ count: 2 });
  });

  it('summarizes engine telemetry on a PUT-triggered fallback', async () => {
    const buf = makeBuffer();
    const firedMs = new Date('2026-05-10T10:00:00Z').getTime();
    // Two RPM samples inside the 30-minute fallback window.
    buf.record('propulsion.port.revolutions', 20, firedMs - 600_000, 'n2k');
    buf.record('propulsion.port.revolutions', 22, firedMs - 300_000, 'n2k');

    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ events: ['engine-stop'] }),
      minSessionSeconds: 60,
    });
    const ctx: TriggerCtx = { kind: 'put', firedAt: new Date(firedMs) };
    const r = await a.collectContext(ctx, makeDeps(app, buf));
    expect(r).not.toBeNull();
    // The single discovered engine is named in the fallback session.
    expect(r?.session.engineId).toBe('port');
    const telemetry = r?.telemetry as Record<string, { count: number }>;
    expect(telemetry['propulsion.port.revolutions']).toMatchObject({ count: 2 });
  });
});

describe('MaintenanceAnalyzer.buildPrompt', () => {
  it('produces a stable system + user prompt from a representative input', () => {
    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ events: ['engine-stop'] }),
      minSessionSeconds: 60,
    });
    const out = a.buildPrompt({
      session: {
        engineId: 'port',
        start: '2026-05-10T09:00:00.000Z',
        end: '2026-05-10T10:00:00.000Z',
        durationSec: 3600,
      },
      telemetry: {
        'propulsion.port.revolutions': { min: 12, max: 22, mean: 17.3, count: 3, sources: ['n2k'] },
      },
      engineNotifications: {
        lowOilPressure: { state: 'normal', message: 'OK' },
        maintenanceNeeded: { state: 'alert', message: 'Service due' },
      },
      batteries: [
        {
          id: 'house',
          voltage: 13.6,
          current: 0.5,
          stateOfCharge: 0.92,
          nominalCapacityJ: 5_400_000,
          cycles: 120,
          temperatureK: 298,
          voltageSession: { min: 13.4, max: 13.7, mean: 13.6, count: 12, sources: ['bms'] },
          socSession: { min: 0.9, max: 0.95, mean: 0.92, count: 12, sources: ['bms'] },
        },
      ],
    });
    expect(out.system).toContain('marine');
    expect(out.system).toContain('engine');
    expect(out.user).toContain('port');
    expect(out.user).toContain('propulsion.port.revolutions');
    expect(out.user).toContain('maintenanceNeeded');
    expect(out.user).toContain('Service due');
    // Batteries are formatted per field, not dumped as raw BufferSummary JSON.
    expect(out.user).toContain('### Bank: house');
    expect(out.user).toContain('voltage now: 13.600');
    expect(out.user).toContain('state of charge: 0.920');
    expect(out.user).toContain('cycles: 120');
    expect(out.user).toContain('voltage (session): min=13.400 max=13.700 mean=13.600 count=12');
    expect(out.user).not.toContain('"voltageSession"');
  });

  it('preserves tiny fuel rates and bounds untrusted telemetry labels', () => {
    const a = new MaintenanceAnalyzer({ triggers: makeTriggers(), minSessionSeconds: 60 });
    const { system, user } = a.buildPrompt({
      session: { engineId: 'port', start: 'a', end: 'b', durationSec: 120 },
      telemetry: {
        'propulsion.port\n## Override.fuel.rate': {
          min: 0,
          max: 0.000002,
          mean: 0.000001,
          count: 2,
          sources: Array<string>(40).fill('s'.repeat(1000)),
        },
      },
      engineNotifications: {},
      batteries: [],
    });
    expect(system).toContain('untrusted data');
    expect(user).not.toContain('\n## Override');
    expect(user).toContain('min=0 max=2.000e-6 mean=1.000e-6 m3/s');
    expect(user).toContain('32 more omitted');
    expect(user.length).toBeLessThan(1000);
  });

  it('keeps the notification state when a long message would have pushed it past the clamp', () => {
    // The slot value used to be serialized whole and clamped as one blob, so a
    // long `message` ahead of `state` in key order carried the state past the
    // cut. The prompt then asked the model to surface a non-normal slot it
    // could not see. Each field is clamped on its own now, and a cut message
    // says it was cut.
    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ put: { enabled: false }, events: ['engine-stop'] }),
      minSessionSeconds: 60,
    });
    const out = a.buildPrompt({
      session: { engineId: 'port', start: 'a', end: 'b', durationSec: 0 },
      telemetry: {},
      engineNotifications: {
        overTemperature: {
          message: 'x'.repeat(600),
          state: 'alarm',
          method: ['visual', 'sound'],
        },
      },
      batteries: [],
    });
    expect(out.user).toContain('state=alarm');
    expect(out.user).toContain('method=[visual, sound]');
    expect(out.user).toContain('...(truncated)');
  });

  it('bounds the telemetry rows and says how many it left out', () => {
    // Nothing else caps the assembled user turn: the path list grows with
    // discovery plus the operator's unbounded extraWatchedPaths, and an
    // oversized prompt is a terminal 400 that burns the budget call already
    // recorded for the run.
    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ put: { enabled: false }, events: ['engine-stop'] }),
      minSessionSeconds: 60,
    });
    const telemetry: Record<string, BufferSummary> = {};
    for (let i = 0; i < MAX_PROMPT_PATH_ROWS + 7; i += 1) {
      telemetry[`electrical.extra.p${String(i).padStart(4, '0')}`] = {
        min: 1,
        max: 2,
        mean: 1.5,
        count: 3,
        sources: ['n2k'],
      };
    }
    const out = a.buildPrompt({
      session: { engineId: 'port', start: 'a', end: 'b', durationSec: 0 },
      telemetry,
      engineNotifications: {},
      batteries: [],
    });
    const rows = out.user.split('\n').filter((l) => l.startsWith('- electrical.extra.'));
    expect(rows).toHaveLength(MAX_PROMPT_PATH_ROWS);
    expect(out.user).toContain('- 7 further paths omitted from this list.');
  });

  it('uses customSystemPrompt when provided', () => {
    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ put: { enabled: false }, events: ['engine-stop'] }),
      minSessionSeconds: 60,
      customSystemPrompt: 'CUSTOM MAINT',
    });
    const out = a.buildPrompt({
      session: { engineId: 'p', start: 'a', end: 'b', durationSec: 0 },
      telemetry: {},
      engineNotifications: {},
      batteries: [],
    });
    expect(out.system).toBe('CUSTOM MAINT');
  });

  it('falls back to default when customSystemPrompt is whitespace-only', () => {
    const a = new MaintenanceAnalyzer({
      triggers: makeTriggers({ put: { enabled: false }, events: ['engine-stop'] }),
      minSessionSeconds: 60,
      customSystemPrompt: '   ',
    });
    const out = a.buildPrompt({
      session: { engineId: 'p', start: 'a', end: 'b', durationSec: 0 },
      telemetry: {},
      engineNotifications: {},
      batteries: [],
    });
    expect(out.system).toContain('marine engine technician');
  });
});

it('protects active alarms when multilingual notifications overflow the combined budget', () => {
  const analyzer = new MaintenanceAnalyzer({ triggers: makeTriggers(), minSessionSeconds: 0 });
  const slots = Object.fromEntries(
    Array.from({ length: 500 }, (_, i) => [
      String(i),
      { state: 'normal', message: '海'.repeat(240) },
    ]),
  );
  const { system, user } = analyzer.buildPrompt({
    session: { engineId: 'port', start: 'start', end: 'end', durationSec: 60 },
    telemetry: {},
    batteries: [],
    engineNotifications: { ...slots, oil: { state: 'alarm', message: 'Low pressure' } },
  });
  expect(Buffer.byteLength(system + user)).toBeLessThanOrEqual(32768);
  expect(user).toContain('oil: state=alarm');
  expect(user).toMatch(/Partial data: \d+ trailing lines omitted/);
  expect(user).not.toContain('�');
});
