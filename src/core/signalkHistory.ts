import { Temporal } from '@js-temporal/polyfill';
import type { Context, history, Path } from '@signalk/server-api';
import type { PluginApp } from './app.js';
import { EngineWindow } from './engineWindow.js';
import { asFiniteNumber, DAY_MS, HOUR_MS, MINUTE_MS } from './format.js';
import type {
  EngineBinHistory,
  EngineWindowRequest,
  HistoryProvider,
  PathWindowSummary,
} from './history.js';
import { abortable } from './http.js';

const SELF = 'vessels.self' as Context;
// signalk-questdb limits raw reads to 10,000 rows per column without a
// continuation token. A shorter response can safely be consumed as a whole.
const RAW_LIMIT = 10_000;
const MAX_PATHS_PER_QUERY = 4;
const MAX_QUERIES = 2_000;
const MAX_ROWS = 2_000_000;
const BUDGET_ERROR = 'Signal K history exceeded its bounded query budget';

function querySignal(caller: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

function range(fromMs: number, toMs: number) {
  return {
    context: SELF,
    from: Temporal.Instant.fromEpochMilliseconds(fromMs),
    to: Temporal.Instant.fromEpochMilliseconds(toMs),
  };
}

class UnsupportedHistory extends Error {}

interface Page {
  columns: Map<string, number>;
  rows: { timestamp: number; row: history.DataRow }[];
}

function decodePage(
  response: history.ValuesResponse,
  paths: string[],
  start: number,
  end: number,
): Page {
  // Providers may publish an effective resolution even if none was requested.
  if ('resolution' in response && response.resolution) {
    throw new UnsupportedHistory('Signal K history returned aggregated observations');
  }
  const columns = new Map<string, number>();
  for (const [index, { path, method }] of response.values.entries()) {
    if (!paths.includes(path)) continue;
    if (columns.has(path) || method !== 'average') {
      throw new UnsupportedHistory(
        'Signal K history requires a single raw observation series per path',
      );
    }
    columns.set(path, index + 1);
  }

  // Some providers include both endpoints. Only keep [start, end) so each
  // boundary observation participates exactly once in a multi-page query.
  const rows: Page['rows'] = [];
  for (const row of response.data) {
    if (typeof row[0] !== 'string') continue;
    const timestamp = Date.parse(row[0]);
    if (timestamp >= start && timestamp < end) rows.push({ timestamp, row });
  }
  rows.sort((a, b) => a.timestamp - b.timestamp);
  return { columns, rows };
}

export class SignalKHistoryProvider implements HistoryProvider {
  readonly kind = 'signalk' as const;

  constructor(private readonly app: Pick<PluginApp, 'getHistoryApi' | 'selfContext'>) {}

  private async api(signal: AbortSignal): Promise<history.HistoryApi> {
    signal.throwIfAborted();
    if (!this.app.getHistoryApi) throw new Error('Signal K History API is unavailable');
    // The default provider can change during the plugin lifetime.
    return abortable(this.app.getHistoryApi(), signal);
  }

  async probe(abortSignal?: AbortSignal): Promise<boolean> {
    const signal = querySignal(abortSignal, 10_000);
    const api = await this.api(signal);
    signal.throwIfAborted();
    const now = Date.now();
    const paths = await abortable(api.getPaths(range(now - MINUTE_MS, now)), signal);
    // A new installation can have a working provider and no recorded paths.
    return Array.isArray(paths);
  }

  private async pathStats(
    paths: readonly string[],
    fromMs: number,
    toMs: number,
    signal?: AbortSignal,
  ) {
    const totals = new Map<string, { summary: PathWindowSummary; sum: number }>();
    for await (const { columns, rows } of this.pages(paths, fromMs, toMs, signal)) {
      for (const [path, index] of columns) {
        const stats = totals.get(path) ?? {
          summary: { first: null, last: null, count: 0 },
          sum: 0,
        };
        for (const { row } of rows) {
          const value = asFiniteNumber(row[index]);
          if (value == null) continue;
          stats.summary.first ??= value;
          stats.summary.last = value;
          stats.summary.count++;
          stats.sum += value;
        }
        if (stats.summary.count) totals.set(path, stats);
      }
    }
    return totals;
  }

  async summarizePaths(
    paths: readonly string[],
    fromMs: number,
    toMs: number,
    signal?: AbortSignal,
  ): Promise<Map<string, PathWindowSummary>> {
    const totals = await this.pathStats(paths, fromMs, toMs, signal);
    return new Map(Array.from(totals, ([path, { summary }]) => [path, summary]));
  }

  async meanPaths(
    paths: readonly string[],
    fromMs: number,
    toMs: number,
    signal?: AbortSignal,
  ): Promise<Map<string, number>> {
    const totals = await this.pathStats(paths, fromMs, toMs, signal);
    return new Map(Array.from(totals, ([path, { sum, summary }]) => [path, sum / summary.count]));
  }

  async binEngineWindow(
    request: EngineWindowRequest,
    fromMs: number,
    toMs: number,
    abortSignal?: AbortSignal,
  ): Promise<Map<string, EngineBinHistory> | null> {
    const paths = [request.rpmPath, request.fuelRatePath, request.sogPath];
    const window = new EngineWindow(request);
    try {
      for await (const { columns, rows } of this.pages(paths, fromMs, toMs, abortSignal, HOUR_MS)) {
        const rpmIdx = columns.get(request.rpmPath) ?? -1;
        const fuelIdx = columns.get(request.fuelRatePath) ?? -1;
        const sogIdx = columns.get(request.sogPath) ?? -1;
        // A provider may return each metric in a separate row at the same instant.
        let rpm: number | null = null;
        for (const [i, { timestamp, row }] of rows.entries()) {
          const fuel = asFiniteNumber(row[fuelIdx]);
          const sog = asFiniteNumber(row[sogIdx]);
          rpm = asFiniteNumber(row[rpmIdx]) ?? rpm;
          if (fuel != null) window.fuel = { timestamp, value: fuel };
          if (sog != null) window.sog = { timestamp, value: sog };
          if (rpm != null && rows[i + 1]?.timestamp !== timestamp) {
            window.addRpm(timestamp, rpm);
            rpm = null;
          }
        }
      }
      return window.result();
    } catch (err) {
      // Without original observation times a preceding-sample join is unsafe.
      if (err instanceof UnsupportedHistory) return null;
      throw err;
    }
  }

  // getValues materializes one table and has no AbortSignal. Bound the wait,
  // stop issuing queries after cancellation and retain only one page at a time.
  private async *pages(
    paths: readonly string[],
    fromMs: number,
    toMs: number,
    caller?: AbortSignal,
    initialWidth = DAY_MS,
  ): AsyncGenerator<Page> {
    if (!paths.length || fromMs >= toMs) return;
    const signal = querySignal(caller, MINUTE_MS);
    const api = await this.api(signal);
    let queries = 0;
    let rows = 0;
    const unique = [...new Set(paths)];
    for (let i = 0; i < unique.length; i += MAX_PATHS_PER_QUERY) {
      const batch = unique.slice(i, i + MAX_PATHS_PER_QUERY);
      let width = initialWidth;
      let start = fromMs;
      while (start < toMs) {
        signal.throwIfAborted();
        if (++queries > MAX_QUERIES) throw new Error(BUDGET_ERROR);
        const end = Math.min(start + width, toMs);
        // Omitting resolution asks for original timestamps. Setting even a
        // one-second resolution can introduce held values or future matches.
        const response = await abortable(
          api.getValues({
            ...range(start, end),
            pathSpecs: batch.map((path) => ({
              path: path as Path,
              aggregate: 'average',
              parameter: [],
            })),
          }),
          signal,
        );
        signal.throwIfAborted();
        const { context } = response;
        if (
          !context ||
          (context !== SELF && context !== 'self' && context !== this.app.selfContext)
        ) {
          throw new Error('Signal K history returned a different vessel');
        }
        if (response.data.length >= RAW_LIMIT) {
          // Retry the same start with a smaller range. Never fold a possibly
          // truncated page or continue past its last timestamp.
          width = Math.floor((end - start) / 2);
          if (!width) throw new Error(BUDGET_ERROR);
          continue;
        }
        rows += response.data.length;
        if (rows > MAX_ROWS) throw new Error(BUDGET_ERROR);
        yield decodePage(response, batch, start, end);
        start = end;
        if (response.data.length < RAW_LIMIT / 4) width = Math.min(width * 2, DAY_MS);
      }
    }
  }
}
