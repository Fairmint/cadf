// The metric sources of the example publisher service (docs/publishing.md). `cadf serve` imports this
// file (CADF_SOURCES), which exports `sources`: one MetricSource per `source_key` of the methodology.
// Replace `warehouse` with a query against your own data: a database, a provider API, or Canton
// through PQS.
import { cutoffIso, hashInput, onlyParams, requiredParam } from "@fairmint/cadf/publisher";

export const sources = {
  warehouse: {
    async compute(metricKey, cutoff, params) {
      onlyParams(params, ["site"], "warehouse");
      const site = requiredParam(params, "site", "warehouse");
      const stock = { site, count: String(1000 + cutoff.getUTCDate()) }; // your query here
      return {
        metric_key: metricKey,
        cutoff: cutoffIso(cutoff),
        value: stock.count,
        input_hashes: [hashInput("warehouse stock", stock)],
      };
    },
  },
};
