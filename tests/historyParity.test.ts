import type { Context, history, Timestamp } from '@signalk/server-api';
import { expect, it } from 'vitest';
import { AgingAnalyzer } from '../src/analyzers/aging.js';
import { DriftAnalyzer } from '../src/analyzers/drift.js';
import { ForecastAnalyzer } from '../src/analyzers/forecast.js';
import { DAY_MS, HOUR_MS } from '../src/core/format.js';
import { bankPaths, enginePaths, SOG_PATH } from '../src/core/paths.js';
import { SignalKHistoryProvider } from '../src/core/signalkHistory.js';
import { DEFAULT_OPTIONS } from '../src/types.js';
import { makeAnalyzerDeps, makeBuffer, makeMockApp, makeQuestDBStub } from './_mocks.js';

const now = Date.parse('2026-12-01T12:00:00Z');
const { capacityActual, cycles } = bankPaths('house');
const { rpm, fuelRate } = enginePaths('port');
const pressure = 'environment.outside.pressure';

function recordedHistory() {
  const samples: [number, Record<string, number>][] = [
    [now - 3 * DAY_MS, { [capacityActual]: 100_000, [cycles]: 100 }],
    [now - DAY_MS, { [capacityActual]: 99_000, [cycles]: 105 }],
    [now - 60 * HOUR_MS, { [pressure]: 101_000 }],
    [now - 34 * HOUR_MS, { [pressure]: 102_000 }],
  ];
  for (const days of [2, 14]) {
    for (let i = 0; i < 30; i++) {
      const at = now - days * DAY_MS + i * 10_000;
      samples.push([at - 1000, { [fuelRate]: days === 2 ? 2 : 1, [SOG_PATH]: 4 }]);
      samples.push([at, { [rpm]: 20 }]);
    }
  }
  const api: history.HistoryApi = {
    getPaths: async () => [],
    getContexts: async () => [],
    async getValues({ from, to, pathSpecs }) {
      if (!from || !to) throw new Error('Expected a bounded window');
      const values = pathSpecs.map(({ path, aggregate }) => ({ path, method: aggregate }));
      return {
        context: 'vessels.self' as Context,
        range: { from: from.toString() as Timestamp, to: to.toString() as Timestamp },
        values,
        data: samples
          .filter(([at]) => at >= from.epochMilliseconds && at < to.epochMilliseconds)
          .map(([at, row]) => [
            new Date(at).toISOString() as Timestamp,
            ...values.map(({ path }) => row[path] ?? null),
          ]),
      };
    },
  };
  return new SignalKHistoryProvider({ getHistoryApi: async () => api });
}

it('produces the same three analyzer inputs as the corresponding QuestDB summaries', async () => {
  const buffer = makeBuffer();
  buffer.record(capacityActual, 99_000, now, 'bms');
  buffer.record(rpm, 20, now, 'engine');
  buffer.record(pressure, 101_300, now - 60_000, 'weather');
  const ctx = { kind: 'cron', firedAt: new Date(now) } as const;
  const cfg = DEFAULT_OPTIONS.analyzers;
  const native = recordedHistory();
  const columns = (...names: string[]) => names.map((name) => ({ name, type: 'DOUBLE' }));
  const questdb = makeQuestDBStub((sql) => {
    if (sql.includes('first_val'))
      return {
        columns: columns('path', 'first_val', 'last_val', 'n'),
        dataset: [
          [capacityActual, 100_000, 99_000, 2],
          [cycles, 100, 105, 2],
        ],
      };
    if (sql.includes('mean_value'))
      return {
        columns: columns('path', 'mean_value'),
        dataset: [[pressure, 101_500]],
      };
    const recent = sql.includes(new Date(now).toISOString());
    return {
      columns: columns('bin', 'n_fuel', 'n_sog', 'mean_fuel', 'mean_sog'),
      dataset: [['lowCruise', 30, 30, recent ? 2 : 1, 4]],
    };
  });
  const deps = makeAnalyzerDeps(makeMockApp(''), buffer, { questdb });
  for (const analyzer of [
    new AgingAnalyzer(cfg.aging),
    new DriftAnalyzer(cfg.drift),
    new ForecastAnalyzer(cfg.forecast),
  ]) {
    const expected = await analyzer.collectContext(ctx, deps);
    expect(expected, analyzer.id).not.toBeNull();
    const actual = await analyzer.collectContext(ctx, { ...deps, history: native });
    expect(actual, analyzer.id).toEqual(expected);
  }
});
