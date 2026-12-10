// The metric sources of the example publisher service (docs/publishing.md). `cadf serve` imports this
// file (CADF_SOURCES), which exports `sources`: one MetricSource per `source_key` of the methodology.
// Replace them with queries against your own data: a database, a provider API, or Canton through
// PQS. A point source returns the level at the cutoff; a flow source returns the amount over the
// period [start, end) it is asked for, never a running total.
import {
  cutoffIso,
  hashInput,
  onlyParams,
  periodLabel,
  requiredParam,
} from "@fairmint/cadf/publisher";

export const sources = {
  warehouse: {
    kinds: ["point"],
    async compute(request) {
      if (request.kind !== "point") throw new Error("warehouse computes points");
      onlyParams(request.params, ["site"], "warehouse");
      const site = requiredParam(request.params, "site", "warehouse");
      const stock = { site, count: String(1000 + request.cutoff.getUTCDate()) }; // your query here
      return {
        metric_key: request.metric_key,
        cutoff: cutoffIso(request.cutoff),
        value: stock.count,
        input_hashes: [hashInput("warehouse stock", stock)],
      };
    },
  },
  shipments: {
    kinds: ["flow"],
    async compute(request) {
      if (request.kind !== "flow") throw new Error("shipments computes flows");
      onlyParams(request.params, ["site"], "shipments");
      const site = requiredParam(request.params, "site", "shipments");
      const { start, end } = request.period;
      // Your query here: shipped_at >= start and shipped_at < end.
      const days = (end.getTime() - start.getTime()) / 86_400_000;
      const shipped = { site, count: String(40 * days) };
      return {
        metric_key: request.metric_key,
        cutoff: cutoffIso(end),
        period_start: cutoffIso(start),
        value: shipped.count,
        input_hashes: [hashInput(`shipments@${periodLabel(request.period)}`, shipped)],
      };
    },
  },
};
