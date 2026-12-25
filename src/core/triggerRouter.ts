import type { Analyzer, AnalyzerDeps } from '../analyzers/Analyzer.js';
import type { AnalyzerId } from '../analyzers/ids.js';
import { compositeKey, TRUNCATED_NOTE } from './format.js';
import type { HistoryProvider } from './history.js';
import { stringify } from './logger.js';
import type { RunOutcome, TriggerCtx, TriggerKind, TriggerSpec } from './triggerContext.js';

// The run outcomes this router produces are part of the shared vocabulary in
// triggerContext.ts, re-exported here because this is where they are decided.
export type { RunOutcome } from './triggerContext.js';

// Trigger kinds whose producer fires again on its own: cron comes round on the
// next tick and a PUT is the operator pressing the button, so one that lands
// on an in-flight run of the same subject can be skipped outright. Every other
// kind carries a state transition its producer clears as it emits (the battery
// monitor flips the per-bank flag, the engine detector ends the session), so a
// skipped one never comes back; those are deferred instead. Listing the
// replayable kinds rather than the droppable ones keeps a future event kind on
// the safe side of the guard by default.
export const REPLAYABLE_TRIGGER_KINDS: ReadonlySet<TriggerKind> = new Set(['cron', 'put']);

// One deferred trigger, held until the run it landed on settles.
interface DeferredRun {
  analyzer: Analyzer;
  ctx: TriggerCtx;
}

export class TriggerRouter {
  private lastStatus: string | null = null;
  // Run keys with a run in flight (see runKeyFor). A cron fire that overlaps a
  // manual PUT or REST fire, or a retry ladder that outlives the cron
  // interval, would otherwise spend two budget calls and publish two reports
  // for what the operator sees as one event.
  private readonly inFlight = new Set<string>();
  // At most one deferred trigger per in-flight run key, newest wins. A single
  // slot is what keeps the guard's spend bound intact: draining adds at most
  // one call per run it followed, and that call still passes canSpend().
  private readonly pending = new Map<string, DeferredRun>();
  // The run keys whose last run failed, by analyzer. The analyzer's failure
  // notice stands until every one of them has run again, because one bank's
  // success says nothing about the alert another bank could not raise.
  private readonly failing = new Map<AnalyzerId, Set<string>>();

  constructor(
    private analyzers: Analyzer[],
    private deps: AnalyzerDeps,
  ) {}

  // Swap in a history provider discovered after construction. The plugin
  // probes once at start and periodically re-probes an unavailable source.
  setHistory(history: HistoryProvider | null): void {
    this.deps.history = history;
  }

  // Skip SK admin-UI churn when the status string hasn't changed.
  private setStatus(msg: string): void {
    if (msg === this.lastStatus) return;
    this.lastStatus = msg;
    this.deps.setStatus?.(msg);
  }

  private recordFailure(a: Analyzer, key: string, err: unknown): void {
    const keys = this.failing.get(a.id) ?? new Set<string>();
    this.failing.set(a.id, keys.add(key));
    this.lastStatus = null;
    this.deps.setError?.(`${a.title} run failed: ${stringify(err)}`);
  }

  // Finding another sensor ends the startup wait but says nothing about a
  // failed analyzer or the remaining budget.
  noteDiscovery(): void {
    if (this.lastStatus == null && this.failing.size === 0) {
      this.setStatus(this.deps.okStatus ?? 'Running');
    }
  }

  private recordSuccess(a: Analyzer, key: string, direct = false): void {
    if (this.deps.signal?.aborted) return;
    const keys = this.failing.get(a.id);
    const recovered = keys?.delete(key);
    if (recovered && keys?.size === 0) {
      this.failing.delete(a.id);
      this.deps.publisher.clearFailure(a.id);
    }
    if (this.failing.size > 0) {
      if (recovered) {
        this.lastStatus = null;
        this.deps.setError?.(
          `Unresolved analyzer failures: ${[...this.failing.keys()].join(', ')}`,
        );
      }
      return;
    }
    // A direct recovery bypasses the call cap and cannot prove it reset.
    if (!direct || (recovered && this.lastStatus == null)) {
      this.setStatus(this.deps.okStatus ?? 'Running');
    }
  }

  // Run every analyzer with a trigger matching this event: an engine stop, a
  // battery event, or a PUT. Cron is not dispatched here; a cron job names its
  // analyzers and fires them through runById. Returns one outcome per matched
  // analyzer, in match order, so a caller that has to answer for the run (the
  // PUT handler) can report what actually happened instead of blanket
  // success. runOne resolves rather than rejects, so a rejected settlement here
  // would be a bug in runOne itself.
  async dispatch(ctx: TriggerCtx): Promise<RunOutcome[]> {
    const matches = this.analyzers.filter((a) => a.triggers.some((t) => triggerMatches(t, ctx)));
    const settled = await Promise.allSettled(matches.map((a) => this.runOne(a, ctx)));
    return settled.map((result) => (result.status === 'fulfilled' ? result.value : 'failed'));
  }

  // No dispatch, publication, budget reservation, or completion.
  async preview(a: Analyzer, ctx: TriggerCtx): Promise<Record<string, unknown> | null> {
    const input = await a.collectContext(ctx, this.deps);
    if (!input || this.deps.signal?.aborted) return null;
    return this.deps.llm.requestBody(a.buildPrompt(input));
  }

  // Run a single analyzer by id, bypassing trigger matching. The REST fire
  // endpoint names the analyzer directly, so it must run regardless of which
  // triggers the analyzer has enabled.
  async runById(id: AnalyzerId, ctx: TriggerCtx): Promise<RunOutcome> {
    const a = this.analyzers.find((x) => x.id === id);
    if (!a) return 'unknown';
    return this.runOne(a, ctx);
  }

  private runKeyFor(a: Analyzer, ctx: TriggerCtx): string {
    const subject = a.runKey?.(ctx);
    return subject ? compositeKey(a.id, subject) : a.id;
  }

  // Only model work is serialized. Keep the newest non-replayable event.
  private deferOrSkip(a: Analyzer, ctx: TriggerCtx, key: string): RunOutcome {
    if (REPLAYABLE_TRIGGER_KINDS.has(ctx.kind)) {
      this.deps.logger.debug(`${a.id}: a run is already in flight, skipping this trigger`);
      return 'already-running';
    }
    const verb = this.pending.has(key) ? 'replacing the deferred' : 'deferring this';
    this.pending.set(key, { analyzer: a, ctx });
    this.deps.logger.debug(`${a.id}: a run is already in flight, ${verb} ${ctx.kind} trigger`);
    return 'queued';
  }

  // Start the trigger that was deferred while `key` was in flight. The deferred
  // run goes through the same canSpend() gate as any other and the slot holds
  // exactly one entry, so a drain can add at most one call per run it follows
  // and cannot burst past the daily cap. A shutdown drops the slot rather than
  // spending budget on the way down.
  private drainPending(key: string): void {
    const next = this.pending.get(key);
    if (!next) return;
    this.pending.delete(key);
    if (this.deps.signal?.aborted) return;
    void this.runOne(next.analyzer, next.ctx)
      .then((outcome) =>
        this.deps.logger.debug(
          `${next.analyzer.id}: deferred ${next.ctx.kind} run finished: ${outcome}`,
        ),
      )
      .catch((err) =>
        this.deps.logger.error(`${next.analyzer.id}: deferred run threw: ${stringify(err)}`),
      );
  }

  private async runOne(a: Analyzer, ctx: TriggerCtx): Promise<RunOutcome> {
    const key = this.runKeyFor(a, ctx);
    let ownsRun = false;
    let local = false;
    try {
      if (this.deps.signal?.aborted) return 'aborted';
      // Local deltas go out synchronously before the first log write awaits.
      // A late model answer may append context, never touch the alert path.
      if (a.publishDirect) {
        const direct = await a.publishDirect(ctx, this.deps);
        if (direct) {
          this.recordSuccess(a, key, true);
          if (direct === true || this.deps.localOnly || this.inFlight.has(key)) return 'reported';
          local = true;
        }
      }
      if (this.inFlight.has(key)) return this.deferOrSkip(a, ctx, key);
      this.inFlight.add(key);
      ownsRun = true;
      const input = await a.collectContext(ctx, this.deps);
      if (input == null) return local ? 'reported' : 'no-input';
      // stop() aborts the lifecycle signal; bail before spending budget or
      // calling the LLM if a shutdown landed while collectContext was running.
      if (this.deps.signal?.aborted) return 'aborted';
      if (!this.deps.budget.canSpend()) {
        this.deps.logger.debug(`${a.id}: budget exhausted, skipping`);
        this.setStatus('Running: budget exhausted for today');
        return local ? 'reported' : 'budget-exhausted';
      }
      // Record the call here, not after the LLM await: the canSpend() check
      // above and the in-memory counter increment inside recordCall() run with
      // no await between them, so analyzers dispatched concurrently cannot all
      // pass the check before any of them increments the counter and overshoot
      // the daily cap. A call that fails after this point still counts, the
      // intended conservative behavior for a spend cap.
      const { system, user } = a.buildPrompt(input);
      await this.deps.budget.recordCall();
      const result = await this.deps.llm.complete({
        system,
        user,
        abortSignal: this.deps.signal,
        beforeRetry: (previous) => this.approveRetry(previous),
      });
      await this.deps.budget.recordUsage(result.usage);
      // stop() may have run while the model was answering. It has cleared what
      // this plugin had raised, so a report now would stand with nobody to
      // clear it.
      if (this.deps.signal?.aborted) return 'aborted';
      // Copied field by field to exactly the PublishRunMeta contract: the
      // client's usage also carries prompt and completion counts, which no
      // publisher or analyzer reads.
      const { totalTokens, cachedTokens, cost } = result.usage;
      const run = { model: result.model, usage: { totalTokens, cachedTokens, cost } };
      const text = result.truncated ? `${result.text}\n\n${TRUNCATED_NOTE}` : result.text;
      if (a.publishOutput) {
        await a.publishOutput(text, ctx, this.deps, run, input);
      } else {
        await this.deps.publisher.publishReport(a.id, ctx, text, undefined, run);
      }
      if (!local) this.recordSuccess(a, key);
      return 'reported';
    } catch (err) {
      // A shutdown that aborts mid-LLM-call or mid-backoff surfaces here as the
      // abort error. Publishing a failure on the way down would raise a
      // spurious report, and for alerts (failureAudible) an audible N2K alarm,
      // for a run that was only interrupted. Treat it as the same silent no-op
      // as the pre-LLM abort check above.
      if (this.deps.signal?.aborted) {
        this.deps.logger.debug(`${a.id}: aborted during run, skipping failure publish`);
        return 'aborted';
      }
      this.deps.logger.error(`${a.id}: ${stringify(err)}`);
      if (local) return 'reported';
      this.recordFailure(a, key, err);
      await this.deps.publisher
        .publishFailure(a.id, ctx, err, { audible: a.failureAudible })
        .catch((e) =>
          this.deps.logger.debug(`${a.id}: failed to publish failure: ${stringify(e)}`),
        );
      return 'failed';
    } finally {
      if (ownsRun) {
        this.inFlight.delete(key);
        this.drainPending(key);
      }
    }
  }

  // Whether the LLM client may make one more attempt. A retry after a 429 or a
  // gateway fault is free: OpenRouter does not bill an attempt that produced no
  // generation, so it neither counts against the cap nor needs to re-check it.
  // A timeout or an unreadable 200 abandons a request the provider may
  // already be generating and billing for, so the retry that follows counts as
  // a call of its own and stops when the cap is spent. Without this one run
  // could bill four generations against one recorded call. canSpend() and the
  // in-memory increment inside recordCall() stay adjacent with no await between
  // them, for the same reason the pre-call check in runOne needs it.
  private async approveRetry(previous: { mayHaveBeenBilled: boolean }): Promise<boolean> {
    if (!previous.mayHaveBeenBilled) return true;
    if (!this.deps.budget.canSpend()) return false;
    await this.deps.budget.recordCall();
    return true;
  }
}

function triggerMatches(t: TriggerSpec, ctx: TriggerCtx): boolean {
  if (t.kind !== ctx.kind) return false;
  // Cron is dispatched via runById (production registers one cron job per
  // (pattern, timezone) and names its members directly); dispatch never
  // routes cron and a call here is a misuse.
  if (t.kind === 'cron') return false;
  if (t.kind === 'put') return t.path === ctx.put?.path;
  if (t.kind === 'battery-event') return t.subkind === ctx.batteryEvent?.subkind;
  return true;
}
