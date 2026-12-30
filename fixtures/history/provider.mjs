// Installed only in the disposable integration host. One bank has recordings on
// either side of the short window, so each Aging preview must use both ranges.
export const id = 'signalk-history-fixture';
const bank = 'electrical.batteries.fixture';
export const capacity = `${bank}.capacity.actual`;
const cycles = `${bank}.cycles`;

export default function historyFixture(app) {
  const samples = [45, 10, 1].map((days, i) => ({
    time: Date.now() - days * 86_400_000,
    [capacity]: 1_000_000 - i * 10_000,
    [cycles]: 100 + i * 20,
  }));
  return {
    id,
    name: 'History fixture',
    schema: () => ({ type: 'object', properties: {} }),
    start() {
      app.registerHistoryApiProvider({
        async getContexts() {
          return [app.selfContext];
        },
        async getPaths() {
          return [capacity, cycles];
        },
        async getValues({ pathSpecs, from, to, resolution }) {
          if (resolution !== undefined) throw new Error('Expected recorded observations');
          const values = pathSpecs
            .map(({ path, aggregate }) => ({ path, method: aggregate }))
            .reverse();
          const data = samples
            .filter(({ time }) => time >= from.epochMilliseconds && time < to.epochMilliseconds)
            .map((sample) => [
              new Date(sample.time).toISOString(),
              ...values.map(({ path }) => sample[path] ?? null),
            ]);
          return {
            context: app.selfContext,
            range: { from: from.toString(), to: to.toString() },
            values,
            data,
          };
        },
      });
    },
    registerWithRouter(router) {
      // The analyzer discovers banks from live observations. Emit after
      // Companion has subscribed, independent of the server's plugin order.
      router.post('/seed', (_req, res) => {
        app.handleMessage(id, {
          updates: [{ values: [{ path: capacity, value: samples.at(-1)[capacity] }] }],
        });
        res.sendStatus(204);
      });
    },
    stop() {},
  };
}
