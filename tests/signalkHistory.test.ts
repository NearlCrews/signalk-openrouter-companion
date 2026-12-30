import type { Context, history, Path, Timestamp } from '@signalk/server-api';
import { describe, expect, it, vi } from 'vitest';
import { DAY_MS, HOUR_MS } from '../src/core/format.js';
import type { EngineWindowRequest } from '../src/core/history.js';
import { SignalKHistoryProvider } from '../src/core/signalkHistory.js';

const engine: EngineWindowRequest = {
  rpmPath: 'rpm',
  fuelRatePath: 'fuel',
  sogPath: 'sog',
  runningThresholdHz: 5,
  joinWindowMs: 5_000,
  bins: [
    { key: 'slow', maxHz: 10 },
    { key: 'fast', maxHz: Number.POSITIVE_INFINITY },
  ],
};

function timestamp(ms: number): Timestamp {
  return new Date(ms).toISOString() as Timestamp;
}

// Respond like a provider with inclusive endpoints, sparse columns and its own
// column order. Deliberately do not sort here.
function table(
  query: history.ValuesRequest,
  paths: string[],
  samples: [number, ...unknown[]][],
): history.ValuesResponse {
  const start = query.from?.epochMilliseconds ?? 0;
  const end = query.to?.epochMilliseconds ?? 0;
  return {
    context: 'vessels.self' as Context,
    range: { from: timestamp(start), to: timestamp(end) },
    values: paths.map((path) => ({ path: path as Path, method: 'average' })),
    data: samples
      .filter(([ms]) => ms >= start && ms <= end)
      .map(([ms, ...values]) => [timestamp(ms), ...values]),
  };
}

function setup(read: history.HistoryApi['getValues']) {
  const getValues = vi.fn(read);
  const getPaths = vi.fn<history.HistoryApi['getPaths']>().mockResolvedValue([]);
  const getHistoryApi = vi.fn(async () => ({ getPaths, getValues, getContexts: async () => [] }));
  return {
    provider: new SignalKHistoryProvider({ getHistoryApi }),
    getHistoryApi,
    getValues,
    getPaths,
  };
}

describe('SignalKHistoryProvider', () => {
  it('probes the default API for this vessel, including an empty store', async () => {
    const { provider, getHistoryApi, getPaths, getValues } = setup(async (q) => table(q, [], []));
    expect(provider.kind).toBe('signalk');
    await expect(provider.probe()).resolves.toBe(true);
    expect(getHistoryApi).toHaveBeenCalledWith();
    expect(getPaths).toHaveBeenCalledWith(expect.objectContaining({ context: 'vessels.self' }));
    expect(getValues).not.toHaveBeenCalled();
    getHistoryApi.mockRejectedValueOnce(new Error('No history api provider configured'));
    await expect(provider.probe()).rejects.toThrow('No history api provider configured');
    await expect(provider.probe()).resolves.toBe(true);
    await expect(new SignalKHistoryProvider({}).probe()).rejects.toThrow('unavailable');
  });

  it('uses recorded values for first, last, count and sample-weighted means across days', async () => {
    const { provider, getValues } = setup(async (q) =>
      table(
        q,
        ['b', 'other', 'a', 'c'],
        [
          [2 * DAY_MS, 999, null, 999, 999],
          [DAY_MS, 3, null, 9, null],
          [42, null, 99, 3, Number.NaN],
          [20, 0, 12, 'bad', null],
          [0, 6, null, 0, false],
        ],
      ),
    );
    const paths = ['a', 'b', 'b', 'c', 'missing'];
    expect(await provider.summarizePaths(paths, 0, 2 * DAY_MS)).toEqual(
      new Map([
        ['a', { first: 0, last: 9, count: 3 }],
        ['b', { first: 6, last: 3, count: 3 }],
      ]),
    );
    expect(await provider.meanPaths(paths, 0, 2 * DAY_MS)).toEqual(
      new Map([
        ['a', 4],
        ['b', 3],
      ]),
    );
    expect(getValues).toHaveBeenCalledTimes(4);
    const query = getValues.mock.calls[0]?.[0];
    expect(query?.context).toBe('vessels.self');
    expect(query?.pathSpecs).toEqual(
      ['a', 'b', 'c', 'missing'].map((path) => ({
        path,
        aggregate: 'average',
        parameter: [],
      })),
    );
    expect(query).not.toHaveProperty('resolution');
  });

  it('batches larger path sets and skips empty reads', async () => {
    const { provider, getValues } = setup(async (q) =>
      table(
        q,
        q.pathSpecs.map((p) => p.path),
        [[0, ...q.pathSpecs.map(() => 123)]],
      ),
    );
    expect(await provider.meanPaths([], 0, 1)).toEqual(new Map());
    expect(await provider.summarizePaths(['a'], 1, 1)).toEqual(new Map());
    expect(getValues).not.toHaveBeenCalled();
    const paths = ['a', 'b', 'c', 'd', 'e'];
    expect(await provider.meanPaths(paths, 0, 1)).toEqual(new Map(paths.map((p) => [p, 123])));
    expect(getValues).toHaveBeenCalledTimes(2);
  });

  it('retries a capped response with shorter windows without counting a boundary twice', async () => {
    const data: [number, number][] = Array.from({ length: 10_001 }, (_, i) => [i, i]);
    const { provider, getValues } = setup(async (q) => {
      const response = table(q, ['a'], data);
      response.data = response.data.slice(0, 10_000);
      return response;
    });
    expect((await provider.summarizePaths(['a'], 0, 10_001)).get('a')).toEqual({
      first: 0,
      last: 10_000,
      count: 10_001,
    });
    expect(getValues).toHaveBeenCalledTimes(4);
  });

  it('fails a full window if a dense page cannot be split further', async () => {
    const { provider } = setup(async (q) =>
      table(
        q,
        ['a'],
        Array.from({ length: 10_000 }, () => [0, 1]),
      ),
    );
    await expect(provider.meanPaths(['a'], 0, 1)).rejects.toThrow('budget');
  });

  it('carries fresh fuel and speed independently across pages, excluding future and stale values', async () => {
    const { provider } = setup(async (q) =>
      table(
        q,
        ['fuel', 'sog', 'rpm'],
        [
          [HOUR_MS + 1, 99, null, null],
          [HOUR_MS + 5_001, null, null, 10],
          [HOUR_MS, null, null, 6],
          [HOUR_MS, null, 7, null],
          [HOUR_MS - 5_000, 12, null, 3],
          [HOUR_MS + 5_002, null, 5, 10],
          [HOUR_MS + 5_003, null, 3, null],
          [HOUR_MS + 5_003, null, null, 10],
        ],
      ),
    );
    expect(await provider.binEngineWindow(engine, 0, 2 * HOUR_MS)).toEqual(
      new Map([
        ['slow', { fuelCount: 1, sogCount: 1, meanFuelRate: 12, meanSog: 7 }],
        ['fast', { fuelCount: 1, sogCount: 2, meanFuelRate: 99, meanSog: 4 }],
      ]),
    );
  });

  it('ignores malformed timestamps and groups samples independently of row order', async () => {
    const { provider } = setup(async (q) => {
      const response = table(
        q,
        ['rpm', 'sog', 'fuel'],
        [
          [0, 10],
          [0, null, 5],
          [0, null, null, 9],
        ],
      );
      response.data.unshift(['garbage' as Timestamp, 10, 20, 30]);
      return response;
    });
    expect((await provider.binEngineWindow(engine, 0, 10))?.get('fast')).toEqual({
      fuelCount: 1,
      sogCount: 1,
      meanFuelRate: 9,
      meanSog: 5,
    });
  });

  it('skips an engine with no RPM observations', async () => {
    const { provider } = setup(async (q) => table(q, ['sog'], [[0, 3]]));
    await expect(provider.binEngineWindow(engine, 0, 10)).resolves.toBeNull();
  });

  it('refuses to join observations returned under a different aggregation', async () => {
    const { provider } = setup(async (q) => {
      const response = table(q, ['rpm', 'fuel'], [[0, 12, 15]]);
      response.values[0] = { path: 'rpm' as Path, method: 'sma' };
      return response;
    });
    await expect(provider.binEngineWindow(engine, 0, 10)).resolves.toBeNull();
  });

  it('discards partial engine results if the provider imposes a resolution later', async () => {
    const { provider } = setup(async (q) => ({
      ...table(
        q,
        ['rpm', 'fuel'],
        [
          [0, 12, 15],
          [HOUR_MS, 12, 16],
        ],
      ),
      resolution: q.from?.epochMilliseconds ? 60 : undefined,
    }));
    await expect(provider.binEngineWindow(engine, 0, 2 * HOUR_MS)).resolves.toBeNull();
  });

  it('refuses to merge data from separate source columns', async () => {
    const { provider } = setup(async (q) => table(q, ['a', 'a'], [[0, 1, 2]]));
    await expect(provider.meanPaths(['a'], 0, 10)).rejects.toThrow('single raw observation');
  });

  it('accepts the full self context and rejects observations from another vessel', async () => {
    const boat = 'vessels.urn:mrn:imo:mmsi:123456789' as Context;
    const { provider, getHistoryApi } = setup(async (q) => ({
      ...table(q, ['rpm', 'fuel'], [[0, 12, 15]]),
      context: boat,
    }));
    const self = new SignalKHistoryProvider({ getHistoryApi, selfContext: boat });
    expect((await self.meanPaths(['rpm'], 0, 1)).get('rpm')).toEqual(12);
    await expect(provider.binEngineWindow(engine, 0, 1)).rejects.toThrow('different vessel');
  });

  it('bounds a hung API lookup and a hung provider read', async () => {
    const deadline = new AbortController();
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const { provider, getValues, getHistoryApi } = setup(() => new Promise(() => {}));
      getHistoryApi.mockImplementationOnce(() => new Promise(() => {}));
      const checking = provider.probe();
      const reading = provider.binEngineWindow(engine, 0, 1);
      await vi.waitFor(() => expect(getValues).toHaveBeenCalledOnce());
      expect(timer).toHaveBeenCalledWith(10_000);
      expect(timer).toHaveBeenCalledWith(60_000);
      deadline.abort(new DOMException('Deadline', 'TimeoutError'));
      await expect(checking).rejects.toMatchObject({ name: 'TimeoutError' });
      await expect(reading).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally {
      timer.mockRestore();
    }
  });

  it('stops waiting for ongoing provider work and never requests a subsequent page after abort', async () => {
    const controller = new AbortController();
    let resolve: () => void = () => {};
    const { provider, getValues } = setup(
      (q) =>
        new Promise((done) => {
          resolve = () => done(table(q, [], []));
        }),
    );
    const pending = provider.meanPaths(['a'], 0, 2 * DAY_MS, controller.signal);
    await vi.waitFor(() => expect(getValues).toHaveBeenCalledOnce());
    controller.abort(new Error('Stopped'));
    await expect(pending).rejects.toThrow('Stopped');
    resolve();
    await expect(provider.probe(controller.signal)).rejects.toThrow('Stopped');
    expect(getValues).toHaveBeenCalledOnce();
  });
});
