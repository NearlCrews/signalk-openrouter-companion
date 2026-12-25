import {
  boundedPrompt,
  capPromptRows,
  generatedLine,
  omittedPathsLine,
  promptLabels,
  REPORT_BODY_INSTRUCTION,
  REPORT_HEADLINE_INSTRUCTION,
  resolveSystemPrompt,
  sanitizeProducerString,
  TELEMETRY_INSTRUCTION,
} from '../core/cfg.js';
import { SECOND_MS } from '../core/format.js';
import { buildTriggers } from '../core/triggers.js';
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

export interface LivenessCfg extends AnalyzerBaseCfg {
  stalenessThresholdSec: number;
}

export const LIVENESS_DEFAULT_SYSTEM_PROMPT = [
  'You are a marine systems engineer reviewing the health of a Signal K data pipeline.',
  TELEMETRY_INSTRUCTION,
  'You are given a list of Signal K paths, each with the age of its most recent sample, a sample count, and the data sources serving it.',
  'A path marked STALE has produced no sample within the configured staleness window.',
  'A path marked MULTI-SOURCE is served by more than one source. Multiple sources on a path is often intentional sensor redundancy (for example two GPS units or two depth sounders) and is healthy; treat it as a concern only when it looks like one physical device publishing under duplicate source labels.',
  'Treat intermittently-powered equipment as expected: engine and propulsion paths (propulsion.*) go silent whenever the engine is off, so their staleness is normal and not a fault unless other data shows the engine running.',
  'In the report, name any genuinely stale path, and any multi-source path that looks like duplicate labelling rather than real redundancy, and briefly say why it matters.',
  'If everything is reporting normally, say so plainly.',
  'Stick to the facts in the data; do not speculate about causes you cannot see.',
  REPORT_HEADLINE_INSTRUCTION,
  REPORT_BODY_INSTRUCTION,
].join(' ');

interface PathLiveness {
  path: string;
  lastSeenAgeSec: number | null;
  stale: boolean;
  sampleCount: number;
  sources: string[];
  multiSource: boolean;
}

export interface LivenessInput extends AnalysisInput {
  generatedAt: string;
  stalenessThresholdSec: number;
  paths: PathLiveness[];
}

export class LivenessAnalyzer implements Analyzer<LivenessInput> {
  readonly id = 'liveness';
  readonly title = ANALYZER_TITLES.liveness;
  readonly triggers: ReadonlyArray<TriggerSpec>;
  private readonly systemPrompt: string;
  private readonly stalenessThresholdSec: number;

  constructor(cfg: LivenessCfg) {
    this.triggers = buildTriggers(this.id, cfg.triggers);
    this.stalenessThresholdSec = cfg.stalenessThresholdSec;
    this.systemPrompt = resolveSystemPrompt(cfg.customSystemPrompt, LIVENESS_DEFAULT_SYSTEM_PROMPT);
  }

  async collectContext(ctx: TriggerCtx, deps: AnalyzerDeps): Promise<LivenessInput | null> {
    const firedMs = ctx.firedAt.getTime();
    const paths: PathLiveness[] = [];
    for (const path of deps.buffer.pathKeys()) {
      const { newestTs, count, sources } = deps.buffer.scan(path, 0, firedMs);
      const lastSeenAgeSec = newestTs == null ? null : (firedMs - newestTs) / SECOND_MS;
      paths.push({
        path,
        lastSeenAgeSec,
        stale: lastSeenAgeSec == null || lastSeenAgeSec > this.stalenessThresholdSec,
        sampleCount: count,
        sources,
        multiSource: sources.length > 1,
      });
    }
    if (paths.length === 0) return null;
    // Code-unit order, as the maintenance prompt sorts its rows.
    paths.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return {
      generatedAt: new Date(firedMs).toISOString(),
      stalenessThresholdSec: this.stalenessThresholdSec,
      paths,
    };
  }

  buildPrompt(input: LivenessInput): PromptPair {
    const lines: string[] = [];
    lines.push(generatedLine(input.generatedAt));
    lines.push(`## Staleness threshold: ${input.stalenessThresholdSec}s`);
    lines.push('');
    // Stale and multi-source paths are what this analyzer exists to name, so
    // they are the rows a cut must keep.
    const { rows, omitted } = capPromptRows(input.paths, {
      priority: (p) => p.stale || p.multiSource,
    });
    const priority = (p: (typeof rows)[number]) => Number(p.stale || p.multiSource);
    for (const p of [...rows].sort((a, b) => priority(b) - priority(a))) {
      // Show sub-second precision below 60s so a freshly-arrived sample reads
      // as "0.2s ago" rather than the misleading "0s ago"; integer seconds
      // above that since the LLM does not need 100ms precision for a 5-minute
      // stale window.
      const age =
        p.lastSeenAgeSec == null
          ? 'no samples retained'
          : p.lastSeenAgeSec < 60
            ? `${p.lastSeenAgeSec.toFixed(1)}s ago`
            : `${p.lastSeenAgeSec.toFixed(0)}s ago`;
      const flags: string[] = [];
      if (p.stale) flags.push('STALE');
      if (p.multiSource) flags.push('MULTI-SOURCE');
      lines.push(
        `- ${sanitizeProducerString(p.path)}: last sample ${age}; ${p.sampleCount} samples; sources=[${promptLabels(p.sources).join(', ')}]${
          flags.length > 0 ? ` ${flags.join(' ')}` : ''
        }`,
      );
    }
    if (omitted > 0) lines.push(omittedPathsLine(omitted));
    return boundedPrompt(this.systemPrompt, lines);
  }
}
