// The metric sources of the example publisher service (docs/publishing.md). `cadf serve` imports this
// file (CADF_SOURCES), which exports `sources`: one MetricSource per `source_key` of the methodology.
// Replace the numbers with queries against your own data: a database, a provider API, or Canton
// through PQS. A point source returns the level at the cutoff; a flow source returns the amount over
// the period [start, end) it is asked for, never a running total. A source with no data returns `null`:
// that metric is left out, and the others are published.
//
// `sources` may also be a function, async or not, that is given the environment and returns this
// object (to open a connection pool), and the module may export `close` to end what it opened:
//
//   let pool;
//   export const sources = async (env) => {
//     pool = new Pool({ connectionString: env.DATABASE_URL }); // not `pool ??= new Pool(...)`
//     await pool.query("select 1");
//     return { stock: { ... }, shipments: { ... } };
//   };
//   export const close = () => pool?.end();
//
// In a service of several feeds a function that failed is called again, once `close` has ended. A pool
// that `close` has ended is of no use then, so open a new one in each call. After a `close` that never
// ends the function is not called again before a restart.
import {
  cutoffIso,
  hashInput,
  onlyParams,
  periodLabel,
  requiredParam,
  SourceNotReadyError,
} from "@fairmint/cadf/publisher";

export const sources = {
  // Serves every series of `example-warehouse/stock`: `request.dimensions` says which grade.
  stock: {
    kinds: ["point"],
    async compute(request) {
      if (request.kind !== "point") throw new Error("stock computes points");
      onlyParams(request.params, ["commodity"], "stock");
      const commodity = requiredParam(request.params, "commodity", "stock");
      const { grade } = request.dimensions;
      if (grade !== "standard" && grade !== "premium") throw new Error("stock needs a known grade");
      // Your query here: the stock of this grade at `request.cutoff`.
      const base = grade === "premium" ? 200 : 1000;
      const stock = { commodity, grade, tonnes: String(base + request.cutoff.getUTCDate()) };
      return {
        metric_key: request.metric_key,
        cutoff: cutoffIso(request.cutoff),
        value: stock.tonnes,
        input_hashes: [hashInput("warehouse stock", stock)],
      };
    },
  },
  shipments: {
    kinds: ["flow"],
    async compute(request) {
      if (request.kind !== "flow") throw new Error("shipments computes flows");
      onlyParams(request.params, ["commodity"], "shipments");
      const commodity = requiredParam(request.params, "commodity", "shipments");
      const { start, end } = request.period;
      // Data that is not in yet is no failure: the service tries this snapshot again at its next sweep.
      if (end.getTime() > Date.now()) throw new SourceNotReadyError("the period is not over");
      // Your query here: departed_at >= start and departed_at < end.
      const hours = (end.getTime() - start.getTime()) / 3_600_000;
      const shipped = { commodity, tonnes: String(Math.round((40 * hours) / 24)) };
      return {
        metric_key: request.metric_key,
        cutoff: cutoffIso(end),
        period_start: cutoffIso(start),
        value: shipped.tonnes,
        input_hashes: [hashInput(`shipments@${periodLabel(request.period)}`, shipped)],
      };
    },
  },
};
