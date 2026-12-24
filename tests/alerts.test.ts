import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TriggerCtx } from '../src/analyzers/Analyzer.js';
import { AlertAnalyzer } from '../src/analyzers/alerts.js';
import { Logger } from '../src/core/logger.js';
import { ReportPublisher } from '../src/core/publisher.js';
import {
  cleanupTmpDir,
  firstNotificationValue,
  type MockApp,
  makeAnalyzerDeps,
  makeBuffer,
  makeMockApp,
  makeRouterDeps,
  makeRunMeta,
  makeTmpDir,
  makeTriggers,
} from './_mocks.js';

function makeCfg(overrides: Partial<{ events: string[] }> = {}) {
  return {
    triggers: makeTriggers({
      put: { enabled: false },
      events: overrides.events ?? [
        'low-soc-enter',
        'low-soc-exit',
        'cell-imbalance-enter',
        'cell-imbalance-exit',
      ],
    }),
  };
}

describe('AlertAnalyzer', () => {
  let dir: string;
  let app: MockApp;
  beforeEach(async () => {
    dir = await makeTmpDir();
    app = makeMockApp(dir);
  });
  afterEach(async () => {
    await cleanupTmpDir(dir);
  });

  it('declares battery-event triggers from the events array in config', () => {
    const a = new AlertAnalyzer(makeCfg());
    const subkinds = a.triggers
      .filter((t) => t.kind === 'battery-event')
      .map((t) => (t as { kind: 'battery-event'; subkind: string }).subkind)
      .sort();
    expect(subkinds).toEqual([
      'cell-imbalance-enter',
      'cell-imbalance-exit',
      'low-soc-enter',
      'low-soc-exit',
    ]);
  });

  it('listens for the recovery of every alert it can raise, and for nothing else unasked', () => {
    const a = new AlertAnalyzer(makeCfg({ events: ['low-soc-enter'] }));
    const subkinds = a.triggers
      .filter((t) => t.kind === 'battery-event')
      .map((t) => (t as { kind: 'battery-event'; subkind: string }).subkind);
    expect(subkinds).toEqual(['low-soc-enter', 'low-soc-exit']);
  });

  it('collectContext returns null without a battery-event ctx', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const ctx: TriggerCtx = { kind: 'cron', firedAt: new Date() };
    expect(await a.collectContext(ctx, makeAnalyzerDeps(app, buf, { publisher }))).toBeNull();
  });

  it('collectContext builds context for low-soc-enter', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    app.setSelfPath('electrical.batteries', {
      house: { voltage: { value: 12.0 }, capacity: { stateOfCharge: { value: 0.25 } } },
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'house',
      batteryEvent: { subkind: 'low-soc-enter', soc: 0.25 },
    };
    const r = await a.collectContext(ctx, makeAnalyzerDeps(app, buf, { publisher }));
    expect(r).not.toBeNull();
    if (!r) throw new Error('Expected low state-of-charge context.');
    expect(r.subkind).toBe('low-soc-enter');
    expect(r.bankId).toBe('house');
    expect((r.snapshot as Record<string, unknown>).stateOfCharge).toBe(0.25);
  });

  it('publishOutput sends an alert-state notification on enter events', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'house',
      batteryEvent: { subkind: 'low-soc-enter', soc: 0.25 },
    };
    await a.publishOutput?.(
      'SoC is at 25%, check house bank.',
      ctx,
      makeAnalyzerDeps(app, buf, { publisher }),
      makeRunMeta(),
    );
    expect(app.published).toHaveLength(1);
    const v = firstNotificationValue(app.published[0]?.delta);
    expect(v.path).toBe('notifications.electrical.batteries.house.lowSoc');
    expect(v.state).toBe('alert');
    // alert state -> method includes 'sound' so `signalk-nmea2000-emitter-cannon` emits Active PGN 126983.
    expect(v.method).toEqual(['visual', 'sound']);
    // Stable, nonzero 16-bit alertId derived from the path.
    expect(typeof v.alertId).toBe('number');
    const line = (await readFile(join(dir, 'reports.jsonl'), 'utf-8')).trim();
    expect(JSON.parse(line).analyzer).toBe('alerts');
  });

  it('publishOutput truncates long alert messages to fit PGN 126985 alertTextDescription', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'house',
      batteryEvent: { subkind: 'low-soc-enter', soc: 0.25 },
    };
    const longText = `House bank SoC dropped to 25%. ${'Voltage trending down across all cells with no detectable charging source connected. '.repeat(10)}`;
    expect(longText.length).toBeGreaterThan(220);
    await a.publishOutput?.(
      longText,
      ctx,
      makeAnalyzerDeps(app, buf, { publisher }),
      makeRunMeta(),
    );
    const sent = firstNotificationValue(app.published[0]?.delta).message;
    // Cap is 64 chars; the previous 200 assertion was a no-op (the wire spec
    // ceiling, not the plugin's truncation budget).
    expect(sent.length).toBeLessThanOrEqual(64);
    expect(sent.endsWith('…')).toBe(true);
    expect(sent.startsWith('House bank SoC dropped to 25%.')).toBe(true);
  });

  it('writes the recovery itself, and leaves every other event to the model', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const { deps, mocks } = makeRouterDeps();
    const fire = (batteryEvent: NonNullable<TriggerCtx['batteryEvent']>) =>
      a.publishDirect(
        { kind: 'battery-event', firedAt: new Date(), bankId: 'house', batteryEvent },
        deps,
      );
    expect(await fire({ subkind: 'low-soc-enter', soc: 0.2 })).toBe(false);
    expect(await a.publishDirect({ kind: 'put', firedAt: new Date() }, deps)).toBe(false);
    expect(mocks.publishOnPath).not.toHaveBeenCalled();
    expect(await fire({ subkind: 'low-soc-exit', soc: 0.45 })).toBe(true);
    expect(await fire({ subkind: 'cell-imbalance-exit', imbalanceV: 0.01 })).toBe(true);
    // The monitor reports 0 when the cells stopped reporting, which is not a
    // measured balance.
    expect(await fire({ subkind: 'cell-imbalance-exit', imbalanceV: 0 })).toBe(true);
    expect(mocks.publishOnPath.mock.calls.map((c) => c[0])).toEqual([
      'house state of charge recovered: 45%',
      'house cell imbalance cleared: 0.01 V',
      'house cell imbalance cleared',
    ]);
  });

  it('publishOutput leaves short messages unchanged', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'house',
      batteryEvent: { subkind: 'low-soc-enter', soc: 0.25 },
    };
    const short = 'House bank SoC dropped to 25%, check charging source.';
    await a.publishOutput?.(short, ctx, makeAnalyzerDeps(app, buf, { publisher }), makeRunMeta());
    expect(firstNotificationValue(app.published[0]?.delta).message).toBe(short);
  });

  it('publishOutput sends a normal-state notification on exit events', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'house',
      batteryEvent: { subkind: 'low-soc-exit', soc: 0.4 },
    };
    await a.publishOutput?.(
      'SoC recovered to 40%.',
      ctx,
      makeAnalyzerDeps(app, buf, { publisher }),
      makeRunMeta(),
    );
    const v = firstNotificationValue(app.published[0]?.delta);
    // Exit re-uses the same canonical per-bank path as enter, with state=normal.
    expect(v.path).toBe('notifications.electrical.batteries.house.lowSoc');
    expect(v.state).toBe('normal');
    // Exit is visual-only so `signalk-nmea2000-emitter-cannon` clears the cached PGN without re-pinging audible.
    expect(v.method).toEqual(['visual']);
  });

  it('collectContext and buildPrompt surface the cell-imbalance line for imbalance events', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    app.setSelfPath('electrical.batteries', {
      starter: { voltage: { value: 12.8 }, capacity: { stateOfCharge: { value: 0.9 } } },
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'starter',
      batteryEvent: { subkind: 'cell-imbalance-enter', imbalanceV: 0.12 },
    };
    const input = await a.collectContext(ctx, makeAnalyzerDeps(app, buf, { publisher }));
    if (input == null) throw new Error('expected a cell-imbalance input');
    expect(input.subkind).toBe('cell-imbalance-enter');
    expect(input.eventData.imbalanceV).toBe(0.12);
    const prompt = a.buildPrompt(input);
    // fmtUnit renders to 3 decimals: 0.12 becomes 0.120 V.
    expect(prompt.user).toContain('Triggering cell imbalance: 0.120 V');
    expect(prompt.user).toContain('Bank: starter');
    // The SoC line is omitted when the event carries no soc.
    expect(prompt.user).not.toContain('Triggering SoC:');
  });

  it('publishOutput sends an alert-state notification on the cellImbalance path for enter events', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'starter',
      batteryEvent: { subkind: 'cell-imbalance-enter', imbalanceV: 0.12 },
    };
    await a.publishOutput?.(
      'Starter cell imbalance 0.12 V.',
      ctx,
      makeAnalyzerDeps(app, buf, { publisher }),
      makeRunMeta(),
    );
    expect(app.published).toHaveLength(1);
    const v = firstNotificationValue(app.published[0]?.delta);
    // Cell-imbalance events route to their own per-bank canonical path, distinct
    // from the lowSoc path, so each gets its own PGN 126983 cache slot.
    expect(v.path).toBe('notifications.electrical.batteries.starter.cellImbalance');
    expect(v.state).toBe('alert');
    expect(v.method).toEqual(['visual', 'sound']);
    expect(typeof v.alertId).toBe('number');
  });

  it('publishOutput sends a normal-state cell-imbalance notification on exit events', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'starter',
      batteryEvent: { subkind: 'cell-imbalance-exit', imbalanceV: 0.01 },
    };
    await a.publishOutput?.(
      'Starter cells balanced.',
      ctx,
      makeAnalyzerDeps(app, buf, { publisher }),
      makeRunMeta(),
    );
    const v = firstNotificationValue(app.published[0]?.delta);
    // Exit re-uses the same cellImbalance path as enter, with state=normal.
    expect(v.path).toBe('notifications.electrical.batteries.starter.cellImbalance');
    expect(v.state).toBe('normal');
    expect(v.method).toEqual(['visual']);
  });

  it('publishOutput forwards run-meta to publishOnPath', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const { deps, mocks } = makeRouterDeps();
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'house',
      batteryEvent: { subkind: 'low-soc-enter', soc: 0.25 },
    };
    const run = {
      model: 'anthropic/claude-haiku-4.5',
      usage: { totalTokens: 50, cachedTokens: 0, cost: 0.0005 },
    };
    await a.publishOutput('House SoC 25%.', ctx, deps, run);
    expect(mocks.publishOnPath).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ run }),
      expect.any(Object),
    );
  });

  it('publishOutput discards the result and logs when subkind or bankId is missing', async () => {
    const a = new AlertAnalyzer(makeCfg());
    const buf = makeBuffer();
    const publisher = new ReportPublisher({
      app,
      pluginId: 'orcb',
      logPath: join(dir, 'reports.jsonl'),
    });
    const errorSpy = vi.fn();
    const deps = {
      ...makeAnalyzerDeps(app, buf, { publisher }),
      logger: new Logger({ debug: vi.fn(), error: errorSpy }),
    };
    // A battery-event ctx with no batteryEvent leaves subkind undefined, so the
    // guard at alerts.publishOutput fires: the LLM text is discarded after the
    // budget was already spent, which is why it is logged rather than silent.
    const ctx: TriggerCtx = {
      kind: 'battery-event',
      firedAt: new Date(),
      bankId: 'starter',
    };
    await a.publishOutput?.('text that should be discarded', ctx, deps, makeRunMeta());
    expect(app.published).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('missing subkind or bankId'));
  });
});
