import type { BufferSummary } from '../core/buffer.js';
import {
  boundedPrompt,
  capPromptRows,
  omittedPathsLine,
  promptLabels,
  REPORT_BODY_INSTRUCTION,
  REPORT_HEADLINE_INSTRUCTION,
  resolveSystemPrompt,
  sanitizeForPrompt,
  sanitizeProducerString,
  TELEMETRY_INSTRUCTION,
} from '../core/cfg.js';
import { discoverEngineIds, WATCH_PREFIXES } from '../core/discovery.js';
import { fmtNumber, MINUTE_MS, SECOND_MS } from '../core/format.js';
import {
  bankPaths,
  engineNotificationsPath,
  enginePathPrefix,
  PROPULSION_PREFIX,
} from '../core/paths.js';
import {
  asTreeMap,
  type BankSnapshot,
  pushBankLines,
  readBankNodes,
  readBankSnapshot,
  readValueAt,
} from '../core/skNode.js';
import { buildTriggers } from '../core/triggers.js';
import { MAINTENANCE_SUPPORTED_EVENTS, type NotificationState, severityRank } from '../types.js';
import type {
  AnalysisInput,
  Analyzer,
  AnalyzerBaseCfg,
  AnalyzerDeps,
  PromptPair,
  TriggerCtx,
  TriggerSpec,
} from './Analyzer.js';
import { ANALYZER_TITLES } from './ids.js';

export interface MaintenanceCfg extends AnalyzerBaseCfg {
  minSessionSeconds: number;
  // Operator-configured extra Signal K paths to fold into the session report.
  // These are buffered by the plugin lifecycle but are not necessarily under
  // WATCH_PREFIXES, so the analyzer must be told about them explicitly.
  extraWatchedPaths?: string[];
}

export const MAINTENANCE_DEFAULT_SYSTEM_PROMPT = [
  'You are an experienced marine engine technician reading raw telemetry from a Signal K server.',
  TELEMETRY_INSTRUCTION,
  'Produce a concise plain-English report of the engine session described in the user content.',
  'Stick to facts present in the data. Do not speculate beyond what the numbers show.',
  'All numeric values are in Signal K SI base units except where the SK spec dictates otherwise: voltage in V, current in A, temperature in K, capacity in J, SoC as a 0-1 ratio. propulsion.*.revolutions is in Hz (rev/s, the documented Signal K unit for that path: do not convert to rad/s). Do not invent unit conversions you cannot derive.',
  'Lead with any raised engine notification. Treat nominal and normal as clear. A session range does not establish the order of events or a trend.',
  'If you cannot identify a cause from the provided fields, say "cause not determinable from telemetry" rather than guessing. Any claim must cite the field that supports it.',
  REPORT_HEADLINE_INSTRUCTION,
  REPORT_BODY_INSTRUCTION,
  'Cover the engine session (engine, duration, what happened), then alarm state and battery state if there is anything worth noting.',
].join(' ');

interface SessionSummary {
  engineId: string;
  start: string;
  end: string;
  durationSec: number;
}

interface BatterySnapshot extends BankSnapshot {
  id: string;
  voltageSession: BufferSummary | null;
  socSession: BufferSummary | null;
}

export interface MaintenanceInput extends AnalysisInput {
  session: SessionSummary;
  telemetry: Record<string, BufferSummary>;
  engineNotifications: Record<string, unknown>;
  batteries: BatterySnapshot[];
}

// When fired by cron or PUT (not engine-stop), maintenance falls back to
// summarizing the last 30 minutes of telemetry as the "session".
const MAINT_FALLBACK_WINDOW_MS = 30 * MINUTE_MS;

// Sentinel engine id used by the cron/PUT fallback when no engine session is
// available and the buffer does not yield a single unambiguous engine.
const UNKNOWN_ENGINE = 'unknown';

export class MaintenanceAnalyzer implements Analyzer<MaintenanceInput> {
  readonly id = 'maintenance';
  readonly title = ANALYZER_TITLES.maintenance;
  readonly triggers: ReadonlyArray<TriggerSpec>;
  private readonly minSessionSeconds: number;
  private readonly extraWatchedPaths: ReadonlySet<string>;
  private readonly systemPrompt: string;

  constructor(cfg: MaintenanceCfg) {
    this.triggers = buildTriggers(this.id, cfg.triggers, (sub) =>
      (MAINTENANCE_SUPPORTED_EVENTS as readonly string[]).includes(sub)
        ? { kind: 'engine-stop' }
        : null,
    );
    this.minSessionSeconds = cfg.minSessionSeconds;
    this.extraWatchedPaths = new Set(cfg.extraWatchedPaths ?? []);
    this.systemPrompt = resolveSystemPrompt(
      cfg.customSystemPrompt,
      MAINTENANCE_DEFAULT_SYSTEM_PROMPT,
    );
  }

  async collectContext(ctx: TriggerCtx, deps: AnalyzerDeps): Promise<MaintenanceInput | null> {
    let engineId: string;
    let startMs: number;
    let endMs: number;
    if (ctx.kind === 'engine-stop') {
      const sess = ctx.engineSession;
      if (!sess || sess.durationSec < this.minSessionSeconds) return null;
      engineId = sess.engineId;
      startMs = sess.start.getTime();
      endMs = sess.end.getTime();
    } else if (ctx.kind === 'put' || ctx.kind === 'cron') {
      endMs = ctx.firedAt.getTime();
      startMs = endMs - MAINT_FALLBACK_WINDOW_MS;
      // No engine session is supplied on a cron/PUT fire. Recover the engine
      // id from the buffer when the vessel has exactly one, so the fallback
      // report both names the engine and scopes its telemetry correctly.
      const discovered = discoverEngineIds(deps.buffer.pathKeys());
      engineId = discovered.length === 1 && discovered[0] ? discovered[0] : UNKNOWN_ENGINE;
    } else {
      return null;
    }

    const watchedPaths = listWatchedPaths(deps, engineId, this.extraWatchedPaths);
    const telemetry: Record<string, BufferSummary> = {};
    for (const path of watchedPaths) {
      const s = deps.buffer.summarize(path, startMs, endMs);
      if (s) telemetry[path] = s;
    }
    const engineNotifications = snapshotEngineNotifications(deps, engineId);
    const batteries = snapshotBatteries(deps, startMs, endMs);

    return {
      session: {
        engineId,
        start: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
        durationSec: Math.round((endMs - startMs) / SECOND_MS),
      },
      telemetry,
      engineNotifications,
      batteries,
    };
  }

  buildPrompt(input: MaintenanceInput): PromptPair {
    const { session, telemetry, engineNotifications, batteries } = input;
    // A normal fuel flow in m3/s rounds to zero at three decimal places.
    const f = (v: number) => (v !== 0 && Math.abs(v) < 0.001 ? v.toExponential(3) : fmtNumber(v));

    const lines: string[] = [];
    lines.push('## Session');
    lines.push(`Engine: ${sanitizeProducerString(session.engineId)}`);
    lines.push(`Start: ${session.start}`);
    lines.push(`End:   ${session.end}`);
    lines.push(`Duration: ${session.durationSec} s`);
    lines.push('');
    lines.push('## Engine notification slots');
    const slots = Object.entries(engineNotifications);
    slots.sort(([, a], [, b]) => notificationPriority(b) - notificationPriority(a));
    for (const [slot, value] of slots) {
      lines.push(`- ${sanitizeProducerString(slot)}: ${formatNotificationSlot(value)}`);
    }
    lines.push('');
    lines.push('## Telemetry');
    // Entries rather than keys: the summary the row renders comes back with
    // the path, so the record is read once per row and the loop needs no guard
    // for an entry the filter has already proved present.
    const reported = Object.entries(telemetry)
      .filter(([, s]) => s.count > 0)
      // Code-unit order, the comparator Array.prototype.sort applies to the
      // bare key list this replaced, so the rendered order does not move.
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const { rows, omitted } = capPromptRows(reported);
    for (const [path, s] of rows) {
      const unit = unitForPath(path);
      const unitSuffix = unit ? ` ${unit}` : '';
      lines.push(
        `- ${sanitizeProducerString(path)}: min=${f(s.min)} max=${f(s.max)} mean=${f(s.mean)}${unitSuffix} count=${f(s.count)} sources=${JSON.stringify(promptLabels(s.sources))}`,
      );
    }
    if (omitted > 0) lines.push(omittedPathsLine(omitted));
    lines.push('');
    lines.push('## Batteries (end-of-session snapshot)');
    for (const b of batteries) {
      pushBankLines(lines, sanitizeProducerString(b.id), b, [
        { label: 'voltage (session)', summary: b.voltageSession },
        { label: 'state of charge (session)', summary: b.socSession },
      ]);
    }
    return boundedPrompt(this.systemPrompt, lines);
  }
}

function notificationPriority(value: unknown): number {
  const state = value && typeof value === 'object' && 'state' in value ? value.state : undefined;
  // Unknown slots follow raised notifications and precede clear slots.
  const rank = severityRank(state as NotificationState);
  return rank < 0 ? severityRank('alert') - 0.5 : rank;
}

// Per-field budgets for a rendered notification slot. Each field is clamped on
// its own, because clamping one serialized blob puts them at the mercy of key
// order: a 600-character `message` ahead of `state` carries the state past the
// cut, and the prompt's instruction to surface a non-normal slot prominently
// then runs on a value with no state left in it.
const NOTIFICATION_STATE_MAX_CHARS = 32;
const NOTIFICATION_MESSAGE_MAX_CHARS = 240;
const NOTIFICATION_METHOD_MAX_CHARS = 32;
const NOTIFICATION_VALUE_MAX_CHARS = 512;

// Render one engine notification slot for the prompt. A Signal K notification
// value contributes its state, message, and method as separately clamped
// fields; anything else falls back to a clamped serialization, which is what a
// slot holding a bare string or an unexpected shape gets.
function formatNotificationSlot(value: unknown): string {
  if (typeof value !== 'object' || value === null) {
    return sanitizeForPrompt(value, NOTIFICATION_VALUE_MAX_CHARS);
  }
  const v = value as { state?: unknown; message?: unknown; method?: unknown };
  const parts: string[] = [];
  if (v.state !== undefined) {
    parts.push(`state=${sanitizeForPrompt(v.state, NOTIFICATION_STATE_MAX_CHARS)}`);
  }
  if (v.message !== undefined) {
    parts.push(`message=${sanitizeForPrompt(v.message, NOTIFICATION_MESSAGE_MAX_CHARS)}`);
  }
  if (Array.isArray(v.method)) {
    const methods = promptLabels(v.method, NOTIFICATION_METHOD_MAX_CHARS);
    parts.push(`method=[${methods.join(', ')}]`);
  }
  if (parts.length > 0) return parts.join('; ');
  return sanitizeForPrompt(JSON.stringify(value), NOTIFICATION_VALUE_MAX_CHARS);
}

function listWatchedPaths(
  deps: AnalyzerDeps,
  engineId: string,
  extraWatchedPaths: ReadonlySet<string>,
): string[] {
  // A null prefix means no specific engine is in scope (cron/PUT fallback on
  // a zero- or multi-engine vessel); in that case every propulsion path is
  // kept rather than scoped to one engine.
  const engPrefix = engineId === UNKNOWN_ENGINE ? null : enginePathPrefix(engineId);
  const out = new Set<string>();
  for (const path of deps.buffer.pathKeys()) {
    if (extraWatchedPaths.has(path)) {
      out.add(path);
      continue;
    }
    if (engPrefix) {
      if (path.startsWith(engPrefix)) {
        out.add(path);
        continue;
      }
      // A definite engine is in scope: drop other engines' propulsion paths.
      if (path.startsWith(PROPULSION_PREFIX)) continue;
    }
    if (WATCH_PREFIXES.some((prefix) => path.startsWith(prefix))) out.add(path);
  }
  return Array.from(out).sort();
}

function snapshotEngineNotifications(
  deps: AnalyzerDeps,
  engineId: string,
): Record<string, unknown> {
  const tree = asTreeMap(deps.app.getSelfPath(engineNotificationsPath(engineId)));
  if (!tree) return {};
  const out: Record<string, unknown> = {};
  for (const slot of Object.keys(tree)) {
    const value = readValueAt(tree, slot);
    if (value !== undefined) out[slot] = value;
  }
  return out;
}

function snapshotBatteries(deps: AnalyzerDeps, startMs: number, endMs: number): BatterySnapshot[] {
  return readBankNodes(deps.app).map(([id, node]) => {
    const paths = bankPaths(id);
    return {
      id,
      ...readBankSnapshot(node),
      voltageSession: deps.buffer.summarize(paths.voltage, startMs, endMs),
      socSession: deps.buffer.summarize(paths.soc, startMs, endMs),
    };
  });
}

// Scanned in order, so the specific suffixes must precede the general ones:
// `capacity.nominal` before the bare `.capacity` a fuel tank ends with.
const UNIT_BY_SUFFIX: ReadonlyArray<readonly [suffix: string, unit: string]> = [
  ['.revolutions', 'Hz'],
  ['.voltage', 'V'],
  // Catches the camelCase forms, such as propulsion.<id>.alternatorVoltage.
  ['Voltage', 'V'],
  ['.current', 'A'],
  ['.temperature', 'K'],
  ['Temperature', 'K'],
  ['.stateOfCharge', 'ratio'],
  ['capacity.nominal', 'J'],
  ['capacity.remaining', 'J'],
  ['capacity.actual', 'J'],
  ['.runTime', 's'],
  ['.fuel.rate', 'm3/s'],
  ['.fuel.used', 'm3'],
  // Signal K tanks report currentLevel as a 0 to 1 ratio, with volumes in m3.
  ['.currentLevel', 'ratio'],
  ['.currentVolume', 'm3'],
  ['.capacity', 'm3'],
  ['.oilPressure', 'Pa'],
  ['.coolantPressure', 'Pa'],
  ['.boostPressure', 'Pa'],
  ['.fuel.pressure', 'Pa'],
  ['.engineLoad', 'ratio'],
];

function unitForPath(path: string): string | null {
  for (const [suffix, unit] of UNIT_BY_SUFFIX) {
    if (path.endsWith(suffix)) return unit;
  }
  return null;
}
