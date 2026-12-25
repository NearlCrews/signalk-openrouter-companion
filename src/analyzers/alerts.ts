import {
  BATTERY_SI_UNITS_INSTRUCTION,
  boundedPrompt,
  resolveSystemPrompt,
  sanitizeProducerString,
  TELEMETRY_INSTRUCTION,
} from '../core/cfg.js';
import { clampAtWord, compositeKey, fmtPercent, fmtRatio, fmtUnit } from '../core/format.js';
import {
  alertIdFor,
  BATTERIES_PARENT_PATH,
  type BatteryAlertKind,
  batteryAlertPath,
} from '../core/paths.js';
import { asTreeMap, readBankSnapshot } from '../core/skNode.js';
import { buildTriggers } from '../core/triggers.js';
import { ALERTS_SUPPORTED_EVENTS } from '../types.js';
import type {
  AnalysisInput,
  Analyzer,
  AnalyzerBaseCfg,
  AnalyzerDeps,
  BatteryEventKind,
  PromptPair,
  PublishRunMeta,
  TriggerCtx,
  TriggerSpec,
} from './Analyzer.js';
import { ANALYZER_TITLES } from './ids.js';

// PGN 126985 (Alert Text Description) is the field chartplotters display.
// Real-world caps observed across MFDs (Raymarine Axiom ~60, B&G Zeus ~70,
// Furuno TZTouch ~80, Garmin ~72), so 64 chars is the safe headline budget.
const MAX_ALERT_MESSAGE_CHARS = 64;

function truncateForN2K(message: string): string {
  return clampAtWord(message, MAX_ALERT_MESSAGE_CHARS, { ellipsis: true });
}

function isBatteryEventKind(s: string): s is BatteryEventKind {
  return (ALERTS_SUPPORTED_EVENTS as readonly string[]).includes(s);
}

// Maps the enter/exit subkind to a canonical per-bank path plus state, so
// enter and exit share one cache slot in `signalk-nmea2000-emitter-cannon`.
const ALERT_ROUTING: Record<
  BatteryEventKind,
  { kind: BatteryAlertKind; state: 'alert' | 'normal' }
> = {
  'low-soc-enter': { kind: 'lowSoc', state: 'alert' },
  'low-soc-exit': { kind: 'lowSoc', state: 'normal' },
  'cell-imbalance-enter': { kind: 'cellImbalance', state: 'alert' },
  'cell-imbalance-exit': { kind: 'cellImbalance', state: 'normal' },
};

// The event that ends each alert.
const RECOVERY_OF: Partial<Record<BatteryEventKind, BatteryEventKind>> = {
  'low-soc-enter': 'low-soc-exit',
  'cell-imbalance-enter': 'cell-imbalance-exit',
};

// The configured events plus the recovery of each one that raises an alert.
// Without it, a configuration that selects only the crossing would raise an
// audible alert that nothing ever clears.
function withRecoveries(events: ReadonlyArray<string>): string[] {
  const recoveries = events.flatMap((e) => (isBatteryEventKind(e) ? (RECOVERY_OF[e] ?? []) : []));
  return [...new Set([...events, ...recoveries])];
}

export type AlertCfg = AnalyzerBaseCfg;

function eventText(bankId: string, event: NonNullable<TriggerCtx['batteryEvent']>): string {
  const bank = clampAtWord(sanitizeProducerString(bankId), 22, { ellipsis: true });
  switch (event.subkind) {
    case 'low-soc-exit':
      return `${bank} state of charge recovered: ${fmtPercent(event.soc)}`;
    case 'cell-imbalance-exit':
      // The monitor also ends an imbalance when the cells stop reporting, and
      // sends 0 for it. That is not a measurement, so it is not shown as one.
      return event.imbalanceV
        ? `${bank} cell imbalance cleared: ${fmtUnit(event.imbalanceV, 'V', { digits: 2 })}`
        : `${bank} cell imbalance cleared`;
    case 'low-soc-enter':
      return `${bank} low state of charge: ${fmtPercent(event.soc)}`;
    case 'cell-imbalance-enter':
      return `${bank} cell imbalance: ${fmtUnit(event.imbalanceV, 'V')}`;
  }
}

export const ALERTS_DEFAULT_SYSTEM_PROMPT = [
  'You are a marine electrical specialist reading raw battery telemetry from a Signal K server.',
  TELEMETRY_INSTRUCTION,
  'A battery bank just crossed a state threshold. Use the triggering measurement for the crossing, even if the later snapshot differs. Do not claim recovery or diagnose a cause.',
  'Add context to the local alarm for the historical log. Identify the bank and measurement, then summarize any relevant snapshot values.',
  BATTERY_SI_UNITS_INSTRUCTION,
  'Stick to facts present in the data. Do not speculate beyond the numbers.',
  'Plain prose, no markdown, no headers, no bullets. At most two short sentences.',
].join(' ');

export interface AlertInput extends AnalysisInput {
  subkind: BatteryEventKind;
  bankId: string;
  eventData: { soc?: number; imbalanceV?: number };
  snapshot: {
    voltage: number | null;
    current: number | null;
    stateOfCharge: number | null;
    cycles: number | null;
  };
}

export class AlertAnalyzer implements Analyzer<AlertInput> {
  readonly id = 'alerts';
  readonly title = ANALYZER_TITLES.alerts;
  readonly triggers: ReadonlyArray<TriggerSpec>;
  // Safety analyzer: a sustained battery-event failure must still beep, so this
  // opts into audible failure. See Analyzer.failureAudible for the rationale.
  readonly failureAudible = true;
  private readonly systemPrompt: string;

  constructor(cfg: AlertCfg) {
    const triggers = { ...cfg.triggers, events: withRecoveries(cfg.triggers.events) };
    this.triggers = buildTriggers(this.id, triggers, (sub) =>
      isBatteryEventKind(sub) ? { kind: 'battery-event', subkind: sub } : null,
    );
    this.systemPrompt = resolveSystemPrompt(cfg.customSystemPrompt, ALERTS_DEFAULT_SYSTEM_PROMPT);
  }

  // Limit concurrent log enrichment per bank and kind.
  runKey(ctx: TriggerCtx): string | null {
    const subkind = ctx.batteryEvent?.subkind;
    if (!subkind || !ctx.bankId) return null;
    return compositeKey(ctx.bankId, ALERT_ROUTING[subkind].kind);
  }

  async publishDirect(ctx: TriggerCtx, deps: AnalyzerDeps): Promise<boolean | 'enrich'> {
    if (ctx.kind !== 'battery-event' || !ctx.batteryEvent || !ctx.bankId) return false;
    const { kind, state } = ALERT_ROUTING[ctx.batteryEvent.subkind];
    const path = batteryAlertPath(ctx.bankId, kind);
    const text = eventText(ctx.bankId, ctx.batteryEvent);
    await deps.publisher.publishOnPath(
      truncateForN2K(text),
      { analyzerId: this.id, ctx },
      { path, state, alertId: alertIdFor(path), logText: text },
    );
    return state === 'alert' ? 'enrich' : true;
  }

  async collectContext(ctx: TriggerCtx, deps: AnalyzerDeps): Promise<AlertInput | null> {
    if (ctx.kind !== 'battery-event' || !ctx.batteryEvent || !ctx.bankId) return null;
    const bankNode = asTreeMap(deps.app.getSelfPath(BATTERIES_PARENT_PATH))?.[ctx.bankId];
    const { voltage, current, stateOfCharge, cycles } = readBankSnapshot(bankNode);
    return {
      subkind: ctx.batteryEvent.subkind,
      bankId: ctx.bankId,
      eventData: {
        soc: ctx.batteryEvent.soc,
        imbalanceV: ctx.batteryEvent.imbalanceV,
      },
      snapshot: { voltage, current, stateOfCharge, cycles },
    };
  }

  buildPrompt(input: AlertInput): PromptPair {
    const lines = [`Event: ${input.subkind}`, `Bank: ${sanitizeProducerString(input.bankId)}`];
    const ed = input.eventData;
    if (typeof ed.soc === 'number') lines.push(`Triggering SoC: ${fmtRatio(ed.soc)}`);
    if (typeof ed.imbalanceV === 'number') {
      lines.push(`Triggering cell imbalance: ${fmtUnit(ed.imbalanceV, 'V')}`);
    }
    const snap = input.snapshot;
    lines.push(`Voltage now: ${fmtUnit(snap.voltage, 'V')}`);
    lines.push(`Current now: ${fmtUnit(snap.current, 'A')}`);
    lines.push(`SoC now: ${fmtRatio(snap.stateOfCharge)}`);
    if (snap.cycles != null) lines.push(`Cycles: ${snap.cycles}`);
    return boundedPrompt(this.systemPrompt, lines);
  }

  async publishOutput(
    text: string,
    ctx: TriggerCtx,
    deps: AnalyzerDeps,
    run: PublishRunMeta,
  ): Promise<void> {
    const subkind = ctx.batteryEvent?.subkind;
    const bankId = ctx.bankId;
    // collectContext already guarantees both; this is a type guard. If it ever
    // fires the LLM result is discarded after the budget was spent, so log it.
    if (!subkind || !bankId) {
      deps.logger.error('alerts.publishOutput: missing subkind or bankId; discarding result');
      return;
    }
    await deps.publisher.logOnly(
      `Context for ${sanitizeProducerString(bankId)} ${subkind} at ${ctx.firedAt.toISOString()}: ${text}`,
      { analyzerId: this.id, ctx, run },
    );
  }
}
