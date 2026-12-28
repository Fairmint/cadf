/**
 * The series vectors (`vectors/series.json`): methodologies, items and series
 * of snapshots, each with the checks of VERIFY it breaks ("Check an item"
 * steps 7, 8 and 10, "Check the series"), and how a reader reads a flow. Each case
 * states its checks from the text; generating the file fails when the
 * reference validator finds others.
 */
import { flowPeriods, latestBySeries, sumFlow, withoutWithdrawn } from "../src/consumer/series.js";
import { canonicalize, type HashedItem, makeItemId } from "../src/core/index.js";
import type { CadfItem } from "../src/core/types.js";
import { methodologyHash } from "../src/publisher/methodology.js";
import type { Methodology, MethodologyMetric, ReleaseRule } from "../src/publisher/types.js";
import { addSeconds } from "../src/rules/schedule.js";
import {
  correctionKeepErrors,
  itemPeriodErrors,
  methodologyDocumentErrors,
  parseDocument,
  releaseErrors,
  type SeriesFinding,
  seriesProblems,
} from "../src/validate/index.js";

const FEED = "example-series";
const HOUR = 3600;

const STOCK = "example.com/widgets_in_stock";
const WEIGHT = "example.com/widgets_weight";
const MADE = "example.com/widgets_made_total";
const VALUE = "example.com/widgets_value";
const TEMPERATURE = "example.com/line_temperature";
const SHIPPED = "example.com/widgets_shipped";
const RETURNED = "example.com/widgets_returned";
const SCRAPPED = "example.com/widgets_scrapped";

/** 00:00 UTC of a day of January 2027. */
const jan = (day: number): string => `2027-01-${String(day).padStart(2, "0")}T00:00:00Z`;

const ASSET = { id_scheme: "registry-scoped", id: "example:warehouse" };

function point(key: string, unit: string, rule?: ReleaseRule): MethodologyMetric {
  return {
    key,
    kind: "point",
    unit,
    asset: ASSET,
    description: `${key}, for the series vectors.`,
    ...(rule ? { rule } : {}),
  };
}

function flow(key: string, rule?: ReleaseRule): MethodologyMetric {
  return { ...point(key, "count", rule), kind: "flow", series_start: jan(1) };
}

const base: Methodology = {
  name: "series-vectors-0.1",
  feed_id: FEED,
  spec_version: "0.6",
  description: "Methodology of the series vectors.",
  metrics: [
    point(STOCK, "count"),
    point(WEIGHT, "kg", { round_down: "1000" }),
    point(MADE, "count", { never_decrease: true }),
    point(VALUE, "usd", { schedule: { every: "P1M", from: jan(1) }, lag: "P2D" }),
    point(TEMPERATURE, "celsius", { schedule: { every: "PT1H", from: jan(1) } }),
    flow(SHIPPED),
    flow(RETURNED, { lag: "P1D" }),
    flow(SCRAPPED, { schedule: { every: "P1M", from: jan(1) } }),
  ],
};

const urlOf = (m: Methodology): string => `https://feed.example.com/methodology/${m.name}`;

/** `base` under another name, with some entries changed. */
function version(
  name: string,
  description: string,
  changes: Record<string, Partial<MethodologyMetric>>,
): Methodology {
  const metrics = base.metrics.map((m) => ({ ...m, ...changes[m.key] }));
  return { ...base, name, description, metrics };
}

const FROZEN = version("series-vectors-0.2", "Freezes widgets_in_stock and widgets_shipped.", {
  [STOCK]: { rule: { freeze: true } },
  [SHIPPED]: { rule: { freeze: true } },
});
const OTHER_UNIT = version("series-vectors-0.3", "Counts widgets_in_stock in boxes.", {
  [STOCK]: { unit: "boxes" },
});
const OTHER_KIND = version("series-vectors-0.4", "Lists widgets_in_stock as a flow.", {
  [STOCK]: { kind: "flow", series_start: jan(1) },
});
const VERSIONS = [base, FROZEN, OTHER_UNIT, OTHER_KIND];

interface ItemSpec {
  metric: string;
  as_of: string;
  /** Null for a withdrawal. */
  value: string | null;
  revision?: number;
  /** A flow's period; `null` start or end leaves the member out. */
  period?: readonly [string | null, string | null];
  /** Default: the end of the period, or `as_of`. */
  value_as_of?: string;
  /** Default: half an hour after `as_of`. */
  released_at?: string;
  methodology?: Methodology;
  /** A later revision that replaces nothing: it adds what the earlier ones left out. */
  adds?: boolean;
}

const idOf = (metric: string, asOf: string, revision = 1): string =>
  makeItemId({ feedId: FEED, metric, asset: ASSET, asOf, revision });

function item(spec: ItemSpec): HashedItem {
  const m = spec.methodology ?? base;
  const entry = m.metrics.find((x) => x.key === spec.metric);
  if (!entry) throw new Error(`no metric ${spec.metric} in ${m.name}`);
  const revision = spec.revision ?? 1;
  const [start, end] = spec.period ?? [null, null];
  return {
    item_id: idOf(spec.metric, spec.as_of, revision),
    feed_id: FEED,
    asset: entry.asset,
    metric: spec.metric,
    ...(spec.value === null ? { withdrawn: true as const } : { value: spec.value }),
    unit: entry.unit,
    as_of: spec.as_of,
    ...(start === null ? {} : { period_start: start }),
    ...(end === null ? {} : { period_end: end }),
    dimensions: {},
    release: {
      value_as_of: spec.value_as_of ?? end ?? spec.as_of,
      released_at: spec.released_at ?? addSeconds(spec.as_of, HOUR / 2),
    },
    ...(revision > 1 && !spec.adds
      ? { replaces: idOf(spec.metric, spec.as_of, revision - 1) }
      : {}),
    evidence: { methodology: urlOf(m), methodology_sha256: methodologyHash(m) },
  };
}

/** `last` again in the snapshot at `asOf`: a hold. */
const hold = (last: HashedItem, asOf: string, changes: Partial<ItemSpec> = {}): HashedItem =>
  item({
    metric: last.metric,
    as_of: asOf,
    value: last.value ?? null,
    ...(last.period_start !== undefined && last.period_end !== undefined
      ? { period: [last.period_start, last.period_end] as const }
      : {}),
    value_as_of: last.release.value_as_of,
    released_at: last.release.released_at,
    ...changes,
  });

/* Methodology checks (M1 to M4) ------------------------------------- */

const equity = (key: string, kind: "point" | "flow", unit: string) => ({
  ...point(key, unit),
  kind,
  profile: "equity-aggregate/0.1",
  aggregation: "publisher",
  ...(kind === "flow" ? { series_start: jan(1) } : {}),
});
const holdout = (by: string): ReleaseRule => ({
  large_change_holdout: {
    threshold_by: by,
    steps: [{ at_least: "0", threshold: "10" }],
    exempt: [],
  },
});
const withMetrics = (...metrics: unknown[]): unknown => ({
  ...base,
  name: "series-vectors-m",
  metrics,
});

const methodologyCases: { name: string; methodology: unknown; checks: string[] }[] = [
  { name: "valid: points and flows with and without a rule", methodology: base, checks: [] },
  {
    name: "valid: a rule part of the publisher's own",
    methodology: withMetrics(point(STOCK, "count", { "example.com/manual_review": "true" })),
    checks: [],
  },
  {
    name: "M1: an entry without a kind",
    methodology: withMetrics({ ...point(STOCK, "count"), kind: undefined }),
    checks: ["M1"],
  },
  {
    name: "M1: a profile key whose kind is not the profile's",
    methodology: withMetrics(equity("equity-aggregate/holders_count", "flow", "count")),
    checks: ["M1"],
  },
  {
    name: "M1: a profile key whose unit is not the profile's",
    methodology: withMetrics(equity("equity-aggregate/shares_issued", "flow", "count")),
    checks: ["M1"],
  },
  {
    name: "M2: a flow with round_down",
    methodology: withMetrics(flow(SHIPPED, { round_down: "10" })),
    checks: ["M2"],
  },
  {
    name: "M2: a flow with never_decrease",
    methodology: withMetrics(flow(SHIPPED, { never_decrease: true })),
    checks: ["M2"],
  },
  {
    name: "M2: a flow with max_share",
    methodology: withMetrics(flow(SHIPPED, { max_share: "0.3" })),
    checks: ["M2"],
  },
  {
    name: "M2: a flow with large_change_holdout",
    methodology: withMetrics(point(MADE, "count"), flow(SHIPPED, holdout(MADE))),
    checks: ["M2"],
  },
  {
    name: "M3: threshold_by names a flow",
    methodology: withMetrics(point(STOCK, "count", holdout(SHIPPED)), flow(SHIPPED)),
    checks: ["M3"],
  },
  {
    name: "M3: threshold_by names no entry",
    methodology: withMetrics(point(STOCK, "count", holdout(MADE))),
    checks: ["M3"],
  },
  {
    name: "one metric of two assets: two series",
    methodology: withMetrics(flow(SHIPPED), {
      ...flow(SHIPPED),
      asset: { ...ASSET, id: "example:depot" },
    }),
    checks: [],
  },
  {
    name: "M4: a series listed twice, its asset under another name",
    methodology: withMetrics(flow(SHIPPED), {
      ...flow(SHIPPED),
      asset: { ...ASSET, name: "Main warehouse" },
    }),
    checks: ["M4"],
  },
];

/* Item checks (I1 to I4, and the times of step 10) ------------------- */

const D = jan(6);
const shipped = (changes: Partial<ItemSpec> = {}): HashedItem =>
  item({ metric: SHIPPED, as_of: D, value: "12", period: [jan(5), D], ...changes });

const itemCases: {
  name: string;
  item: HashedItem;
  replaced?: HashedItem;
  checks: string[];
}[] = [
  { name: "valid: a point", item: item({ metric: STOCK, as_of: D, value: "340" }), checks: [] },
  {
    name: "valid: a point of an hour within the day",
    item: item({ metric: TEMPERATURE, as_of: "2027-01-05T13:00:00Z", value: "21.5" }),
    checks: [],
  },
  { name: "valid: a flow over one day", item: shipped(), checks: [] },
  {
    name: "valid: a flow over an hour and a half",
    item: shipped({ period: ["2027-01-05T10:30:00Z", "2027-01-05T12:00:00Z"] }),
    checks: [],
  },
  {
    name: "valid: a correction with the same period, released later",
    item: shipped({ revision: 2, value: "13", released_at: "2027-01-06T12:00:00Z" }),
    replaced: shipped(),
    checks: [],
  },
  {
    name: "I1: a point with a period",
    item: item({ metric: STOCK, as_of: D, value: "340", period: [jan(5), D] }),
    checks: ["I1"],
  },
  { name: "I1: a flow without a period", item: shipped({ period: [null, null] }), checks: ["I1"] },
  {
    name: "I1: a flow with period_start only",
    item: shipped({ period: [D, null] }),
    checks: ["I1"],
  },
  {
    name: "I2: a boundary with a fraction of a second",
    item: shipped({ period: ["2027-01-05T00:00:00.000Z", D] }),
    checks: ["I2"],
  },
  {
    name: "I2: a boundary on a day that does not exist",
    item: shipped({ period: ["2026-11-31T00:00:00Z", D] }),
    checks: ["I2"],
  },
  { name: "I2: an empty period", item: shipped({ period: [D, D] }), checks: ["I2"] },
  { name: "I2: a reversed period", item: shipped({ period: [D, jan(5)] }), checks: ["I2"] },
  {
    name: "I3: value_as_of is not the end of the period",
    item: shipped({ value_as_of: jan(5) }),
    checks: ["I3"],
  },
  {
    name: "I4: a correction that moved the period",
    item: shipped({
      revision: 2,
      period: [jan(4), D],
      released_at: "2027-01-06T12:00:00Z",
    }),
    replaced: shipped(),
    checks: ["I4"],
  },
  {
    name: "I4: a correction not released after the item it replaces",
    item: shipped({ revision: 2, value: "13" }),
    replaced: shipped(),
    checks: ["I4"],
  },
  {
    name: "valid: a withdrawal",
    item: shipped({ revision: 2, value: null, released_at: "2027-01-06T12:00:00Z" }),
    replaced: shipped(),
    checks: [],
  },
  {
    name: "I4: a withdrawal of another period than the item it replaces",
    item: shipped({
      revision: 2,
      value: null,
      released_at: "2027-01-06T12:00:00Z",
    }),
    replaced: shipped({ period: [jan(4), jan(5)], released_at: "2027-01-05T00:30:00Z" }),
    checks: ["I4"],
  },
  {
    name: "step 10: a value from after the snapshot's as_of",
    item: item({ metric: STOCK, as_of: D, value: "340", value_as_of: jan(7) }),
    checks: ["step 10"],
  },
];

/* Series checks (S1, S3 to S7) ------------------------------------------ */

interface Archive {
  as_of: string;
  snapshots: { revision: string; items: HashedItem[] }[];
}

/** The archive at `asOf`: revision 1 with `items`, then one revision for each correction. */
function archive(asOf: string, items: HashedItem[], ...corrections: HashedItem[]): Archive {
  return {
    as_of: asOf,
    snapshots: [
      { revision: "1", items },
      ...corrections.map((c, i) => ({ revision: String(i + 2), items: [c] })),
    ],
  };
}

/** One snapshot with one item, at the item's `as_of`. */
const one = (i: HashedItem, ...corrections: HashedItem[]): Archive =>
  archive(i.as_of, [i], ...corrections);

const stock = (day: number, value: string | null, changes: Partial<ItemSpec> = {}): HashedItem =>
  item({ metric: STOCK, as_of: jan(day), value, ...changes });
/** A day's shipments, released at the day's end: `ship(2, "4")` covers 1 January. */
const ship = (day: number, value: string | null, changes: Partial<ItemSpec> = {}): HashedItem =>
  item({
    metric: SHIPPED,
    as_of: jan(day),
    value,
    period: [jan(day - 1), jan(day)],
    ...changes,
  });
const weight = (day: number, value: string): HashedItem =>
  item({ metric: WEIGHT, as_of: jan(day), value });
const made = (day: number, value: string | null, changes: Partial<ItemSpec> = {}): HashedItem =>
  item({ metric: MADE, as_of: jan(day), value, ...changes });
const temperature = (asOf: string, value: string): HashedItem =>
  item({ metric: TEMPERATURE, as_of: asOf, value });
const value = (asOf: string, amount: string, valueAsOf: string): HashedItem =>
  item({ metric: VALUE, as_of: asOf, value: amount, value_as_of: valueAsOf });

/** The same item of another asset. */
function otherAsset(i: HashedItem): HashedItem {
  const asset = { ...ASSET, id: "example:depot" };
  const item_id = makeItemId({ feedId: FEED, metric: i.metric, asset, asOf: i.as_of });
  return { ...i, item_id, asset };
}

const stock2 = stock(2, "340");
const stock2r2 = stock(2, "355", { revision: 2, released_at: "2027-01-03T12:00:00Z" });
const stock2gone = stock(2, null, { revision: 2, released_at: "2027-01-03T12:00:00Z" });
const stock2back = stock(2, "341", { revision: 3, released_at: "2027-01-04T12:00:00Z" });
const ship2gone = ship(2, null, { revision: 2, released_at: "2027-01-03T12:00:00Z" });
const ship2 = ship(2, "4");
const ship2r2 = ship(2, "6", { revision: 2, released_at: "2027-01-03T12:00:00Z" });
const scrapped = item({
  metric: SCRAPPED,
  as_of: "2027-02-01T00:00:00Z",
  value: "9",
  period: [jan(1), "2027-02-01T00:00:00Z"],
});

const seriesCases: {
  name: string;
  /** The `as_of` of every snapshot of the feed; left out, `archives` are all of them. */
  as_ofs?: string[];
  archives: Archive[];
  checks: string[];
}[] = [
  {
    name: "valid: a point and a flow released by every snapshot",
    archives: [2, 3, 4].map((d) =>
      archive(jan(d), [stock(d, String(340 - d)), ship(d, String(d))]),
    ),
    checks: [],
  },
  {
    name: "valid: snapshots at any instant, as a feed that publishes when a value changes makes them",
    archives: ["2027-01-02T09:14:07Z", "2027-01-02T09:14:52Z", "2027-01-19T00:00:00Z"].map(
      (asOf, i) => one(item({ metric: STOCK, as_of: asOf, value: String(340 + i) })),
    ),
    checks: [],
  },
  {
    name: "valid: an hourly point",
    archives: ["10", "11", "12"].map((h) => one(temperature(`2027-01-02T${h}:00:00Z`, "21.5"))),
    checks: [],
  },
  {
    name: "valid: a metric left out of a snapshot, and repeated in another",
    archives: [
      one(stock2),
      archive(jan(3), [ship(3, "7")]),
      one(hold(stock2, jan(4))),
      one(stock(5, "350")),
    ],
    checks: [],
  },
  {
    name: "valid: one metric of two assets, each a series of its own",
    archives: [2, 3].map((d) =>
      archive(jan(d), [stock(d, "340"), otherAsset(stock(d, "12", { released_at: jan(d + 1) }))]),
    ),
    checks: [],
  },
  {
    name: "valid: a correction adds a metric that its snapshot left out, after a later release",
    archives: [
      one(stock2),
      archive(
        jan(3),
        [ship(3, "7")],
        stock(3, "345", { revision: 2, adds: true, released_at: "2027-01-04T12:00:00Z" }),
      ),
      one(stock(4, "350")),
    ],
    checks: [],
  },
  {
    name: "valid: a correction replaces a hold with the value that came late, and the next snapshot held too",
    archives: [
      one(stock2),
      one(
        hold(stock2, jan(3)),
        stock(3, "345", { revision: 2, released_at: "2027-01-04T12:00:00Z" }),
      ),
      one(hold(stock2, jan(4))),
      one(hold(stock(3, "345", { released_at: "2027-01-04T12:00:00Z" }), jan(5))),
    ],
    checks: [],
  },
  {
    name: "valid: a correction releases the period a flow missed, after the next one",
    archives: [
      one(ship2),
      one(hold(ship2, jan(3)), ship(3, "5", { revision: 2, released_at: "2027-01-04T12:00:00Z" })),
      one(ship(4, "6")),
    ],
    checks: [],
  },
  {
    name: "valid: under never_decrease, a release is not below what was released before it",
    archives: [
      one(made(2, "100")),
      one(
        hold(made(2, "100"), jan(3)),
        item({
          metric: MADE,
          as_of: jan(3),
          value: "130",
          revision: 2,
          released_at: "2027-01-04T12:00:00Z",
        }),
      ),
      one(made(4, "120")),
    ],
    checks: [],
  },
  {
    name: "valid: a monthly point lagged by two days, held between its releases",
    archives: [
      one(value(jan(3), "1200", jan(1))),
      one(hold(value(jan(3), "1200", jan(1)), jan(4))),
      one(value("2027-02-03T00:00:00Z", "1300", "2027-02-01T00:00:00Z")),
    ],
    checks: [],
  },
  {
    name: "valid: a scheduled value released late",
    archives: [one(value(jan(9), "1200", jan(1)))],
    checks: [],
  },
  {
    name: "valid: a flow with a gap: the time between its periods has no data",
    archives: [one(ship2), one(ship(5, "5"))],
    checks: [],
  },
  {
    name: "valid: a flow release that covers the days it missed",
    archives: [one(ship2), one(ship(5, "16", { period: [jan(2), jan(5)] }))],
    checks: [],
  },
  { name: "valid: a flow released once a month", archives: [one(scrapped)], checks: [] },
  {
    name: "valid: a hold repeats the replaced value before a correction, and the corrected one after it",
    archives: [one(stock2, stock2r2), one(hold(stock2, jan(3))), one(hold(stock2r2, jan(4)))],
    checks: [],
  },
  {
    name: "valid: under never_decrease, a correction lowers the value the next release compares with",
    archives: [
      one(
        made(2, "100"),
        item({
          metric: MADE,
          as_of: jan(2),
          value: "80",
          revision: 2,
          released_at: "2027-01-02T12:00:00Z",
        }),
      ),
      one(made(3, "90")),
    ],
    checks: [],
  },
  {
    name: "valid: a new methodology freezes a point, which then holds",
    archives: [one(stock2), one(hold(stock2, jan(3), { methodology: FROZEN }))],
    checks: [],
  },
  {
    name: "not checked: a hold of a release that was not read",
    as_ofs: [jan(2), jan(3)],
    archives: [one(hold(stock2, jan(3), { methodology: FROZEN }))],
    checks: [],
  },
  {
    name: "not checked: a hold of a correction that was not read",
    as_ofs: [jan(2), jan(3), jan(4)],
    archives: [one(hold(stock2, jan(3))), one(hold(stock2r2, jan(4)))],
    checks: [],
  },
  {
    name: "valid: a hold repeats a release from before the last one",
    archives: [one(stock2), one(stock(3, "350")), one(hold(stock2, jan(4)))],
    checks: [],
  },
  {
    name: "valid: a value withdrawn, the release before it held, and a value given again later",
    archives: [
      one(stock(1, "330")),
      one(stock2, stock2gone, stock2back),
      one(hold(stock2, jan(3))),
      one(hold(stock(1, "330"), jan(4))),
      one(hold(stock2back, jan(5))),
    ],
    checks: [],
  },
  {
    name: "valid: a withdrawn release released again by a later snapshot",
    archives: [
      one(stock2, stock2gone),
      one(hold(stock2back, jan(4), { released_at: "2027-01-04T00:30:00Z" })),
    ],
    checks: [],
  },
  {
    name: "valid: a flow whose withdrawn period another one covers",
    archives: [one(ship2, ship2gone), one(ship(4, "11", { period: [jan(1), jan(4)] }))],
    checks: [],
  },
  {
    name: "valid: under never_decrease, a withdrawn value counts no more",
    archives: [
      one(made(1, "90")),
      one(made(2, "900"), made(2, null, { revision: 2, released_at: "2027-01-02T12:00:00Z" })),
      one(made(3, "95")),
    ],
    checks: [],
  },
  {
    name: "valid: a unit taken back with its withdrawn value",
    archives: [
      one(
        stock(2, "34", { methodology: OTHER_UNIT }),
        stock(2, null, {
          methodology: OTHER_UNIT,
          revision: 2,
          released_at: "2027-01-02T12:00:00Z",
        }),
      ),
      one(stock(3, "340")),
    ],
    checks: [],
  },
  {
    name: "S1: a hold with another value",
    archives: [one(stock2), one(hold(stock2, jan(3), { value: "999" }))],
    checks: ["S1"],
  },
  {
    name: "S1: a hold with another period",
    archives: [one(ship2), one(hold(ship2, jan(3), { period: ["2026-12-31T00:00:00Z", jan(2)] }))],
    checks: ["S1"],
  },
  {
    name: "S1: a release that is a value in one snapshot and withdrawn in another",
    archives: [one(stock2, stock2r2), one(hold(stock2r2, jan(4), { value: null }))],
    checks: ["S1"],
  },
  {
    name: "S3: two periods that overlap",
    archives: [one(ship2), one(ship(4, "9", { period: ["2027-01-01T12:00:00Z", jan(4)] }))],
    checks: ["S3"],
  },
  {
    name: "S3: a correction adds a period that a later release covers",
    archives: [
      one(ship2),
      one(hold(ship2, jan(3)), ship(3, "5", { revision: 2, released_at: "2027-01-04T12:00:00Z" })),
      one(ship(4, "11", { period: [jan(2), jan(4)] })),
    ],
    checks: ["S3"],
  },
  {
    name: "S4: a correction replaces a release with one of another instant",
    archives: [
      one(
        stock(3, "340", { value_as_of: "2027-01-02T12:00:00Z" }),
        stock(3, "345", { revision: 2, released_at: "2027-01-04T12:00:00Z" }),
      ),
    ],
    checks: ["S4"],
  },
  {
    name: "S4: a value restated without a correction",
    archives: [
      one(stock2),
      one(hold(stock2, jan(3), { value: "341", released_at: "2027-01-03T00:30:00Z" })),
    ],
    checks: ["S4"],
  },
  {
    name: "S4: a correction adds, to a snapshot that left the metric out, another value of an earlier release",
    archives: [
      one(stock2),
      archive(
        jan(3),
        [ship(3, "7")],
        stock(3, "999", {
          revision: 2,
          adds: true,
          value_as_of: jan(2),
          released_at: "2027-01-03T12:00:00Z",
        }),
      ),
    ],
    checks: ["S4"],
  },
  {
    name: "S4: a correction of a hold restates a release of another instant",
    archives: [
      one(stock2),
      one(stock(3, "350")),
      one(
        hold(stock2, jan(4)),
        stock(4, "999", {
          revision: 2,
          value_as_of: jan(3),
          released_at: "2027-01-04T12:00:00Z",
        }),
      ),
    ],
    checks: ["S4"],
  },
  {
    name: "S5: a series that changes its unit",
    archives: [one(stock2), one(stock(3, "34", { methodology: OTHER_UNIT }))],
    checks: ["S5"],
  },
  {
    name: "S5: a series that changes its kind",
    archives: [
      one(stock2),
      one(stock(3, "5", { period: [jan(2), jan(3)], methodology: OTHER_KIND })),
    ],
    checks: ["S5"],
  },
  {
    name: "S6: a release off its schedule",
    archives: [one(temperature("2027-01-02T10:30:00Z", "21.5"))],
    checks: ["S6"],
  },
  {
    name: "S6: a release before its lag",
    archives: [
      one(item({ metric: RETURNED, as_of: jan(3), value: "1", period: [jan(2), jan(3)] })),
    ],
    checks: ["S6"],
  },
  {
    name: "S6: a flow that starts before its series_start",
    archives: [one(ship(2, "4", { period: ["2026-12-31T00:00:00Z", jan(2)] }))],
    checks: ["S6"],
  },
  {
    name: "S6: a frozen flow released",
    archives: [one(ship(2, "4", { methodology: FROZEN }))],
    checks: ["S6"],
  },
  {
    name: "S6: a correction releases a frozen metric",
    archives: [
      one(stock2),
      one(
        hold(stock2, jan(3), { methodology: FROZEN }),
        stock(3, "345", {
          revision: 2,
          released_at: "2027-01-04T12:00:00Z",
          methodology: FROZEN,
        }),
      ),
    ],
    checks: ["S6"],
  },
  {
    name: "S7: a released value that is not rounded",
    archives: [one(weight(2, "5000")), one(weight(3, "5120.5"))],
    checks: ["S7"],
  },
  {
    name: "S7: the value of a release before the last one, not rounded",
    archives: [
      one(weight(2, "5000")),
      one(
        weight(3, "6000"),
        item({
          metric: WEIGHT,
          as_of: jan(3),
          value: "6120.5",
          revision: 2,
          released_at: "2027-01-03T06:00:00Z",
        }),
        item({
          metric: WEIGHT,
          as_of: jan(3),
          value: "6000",
          revision: 3,
          released_at: "2027-01-03T12:00:00Z",
        }),
      ),
      one(weight(4, "6120.5")),
    ],
    checks: ["S7"],
  },
  {
    name: "S7: under never_decrease, a value below the release before it, whose first version was lower",
    archives: [
      one(made(2, "80"), made(2, "100", { revision: 2, released_at: "2027-01-02T12:00:00Z" })),
      one(made(3, "90")),
    ],
    checks: ["S7"],
  },
  {
    name: "S7: a lower value under never_decrease",
    archives: [one(made(2, "100")), one(made(3, "3"))],
    checks: ["S7"],
  },
];

/* Reading a series (SPEC 9.6) --------------------------------------- */

const readingCases: {
  name: string;
  items: HashedItem[];
  /** The item with the series' latest value; null when it has none. */
  latest: string | null;
  /** The items whose value is in effect: stated where a withdrawal is among them, else computed. */
  in_effect?: string[];
  periods?: { period_start: string; period_end: string; value: string }[];
  sums?: { from: string; to: string; value: string | null }[];
}[] = [
  {
    name: "a point: the newest value_as_of wins, at its latest released_at",
    items: [stock2, stock2r2, hold(stock2, jan(3))],
    latest: stock2r2.item_id,
  },
  {
    name: "a point: a withdrawn value, and a hold that repeated it, give way to the release before",
    items: [stock(1, "330"), stock2, stock2gone, hold(stock2, jan(3))],
    latest: idOf(STOCK, jan(1)),
    in_effect: [idOf(STOCK, jan(1))],
  },
  {
    name: "a point: a value given again after its withdrawal; the hold from before it stays taken back",
    items: [
      stock(1, "330"),
      stock2,
      stock2gone,
      stock2back,
      hold(stock2, jan(3)),
      hold(stock2back, jan(5)),
    ],
    latest: idOf(STOCK, jan(5)),
    in_effect: [idOf(STOCK, jan(1)), stock2back.item_id, idOf(STOCK, jan(5))],
  },
  {
    name: "a point whose only value is withdrawn",
    items: [stock2, stock2gone],
    latest: null,
    in_effect: [],
  },
  {
    name: "a flow with a withdrawn period: a gap",
    items: [ship2, ship2gone, hold(ship2, jan(3)), ship(4, "5")],
    latest: idOf(SHIPPED, jan(4)),
    in_effect: [idOf(SHIPPED, jan(4))],
    periods: [{ period_start: jan(3), period_end: jan(4), value: "5" }],
    sums: [
      { from: jan(3), to: jan(4), value: "5" },
      { from: jan(1), to: jan(4), value: null },
    ],
  },
  {
    name: "a flow: a release, its correction, a hold of the correction and a two-day release",
    items: [ship2, ship2r2, hold(ship2r2, jan(4)), ship(5, "9", { period: [jan(2), jan(4)] })],
    latest: idOf(SHIPPED, jan(5)),
    periods: [
      { period_start: jan(1), period_end: jan(2), value: "6" },
      { period_start: jan(2), period_end: jan(4), value: "9" },
    ],
    sums: [
      { from: jan(1), to: jan(4), value: "15" },
      { from: jan(1), to: jan(3), value: null },
      { from: jan(1), to: jan(5), value: null },
    ],
  },
  {
    name: "a flow: two holds of one period, one from before its correction and one from after it",
    items: [hold(ship2, jan(3)), hold(ship2r2, jan(4))],
    latest: idOf(SHIPPED, jan(4)),
    periods: [{ period_start: jan(1), period_end: jan(2), value: "6" }],
    sums: [{ from: jan(1), to: jan(2), value: "6" }],
  },
  {
    name: "a flow with a gap: no sum covers it",
    items: [ship2, ship(5, "5")],
    latest: idOf(SHIPPED, jan(5)),
    periods: [
      { period_start: jan(1), period_end: jan(2), value: "4" },
      { period_start: jan(4), period_end: jan(5), value: "5" },
    ],
    sums: [
      { from: jan(4), to: jan(5), value: "5" },
      { from: jan(1), to: jan(5), value: null },
    ],
  },
];

/** The check that reports each problem text, first match wins. */
const CHECKS: readonly (readonly [RegExp, string])[] = [
  [/kind must be point or flow$|is not the profile's/, "M1"],
  [/must be left out on a flow$/, "M2"],
  [/threshold_by names/, "M3"],
  [/^series .* is listed twice$/, "M4"],
  [/must not carry a period$|needs period_start and period_end$/, "I1"],
  [/is not two UTC instants|is empty or reversed$/, "I2"],
  [/is not the end of period/, "I3"],
  [/^correction /, "I4"],
  [/is after the snapshot's as_of/, "step 10"],
  [/^repeats the release of/, "S1"],
  [/^period .* overlaps /, "S3"],
  [/^restates |^replaces the release of /, "S4"],
  [/^has unit |, and the series is a /, "S5"],
  [/freezes it$|is not on the schedule|is less than .* before as_of|before series_start/, "S6"],
  [/is not a multiple of|under never_decrease$/, "S7"],
];

/** The checks that report `problems`; throws unless they are the ones the case states. */
function confirm(name: string, problems: readonly string[], stated: readonly string[]): void {
  const found = problems.map((text) => CHECKS.find(([re]) => re.test(text))?.[1] ?? `"${text}"`);
  same(name, found, stated);
  if (stated[0] !== undefined && !name.startsWith(`${stated[0]}: `))
    throw new Error(`${name}: its first problem comes from ${stated[0]}`);
}

function same(name: string, got: unknown, expected: unknown): void {
  if (canonicalize(got) !== canonicalize(expected))
    throw new Error(
      `${name}: the library gives ${canonicalize(got)}, the vector states ${canonicalize(expected)}`,
    );
}

function sumOrNull(items: CadfItem[], from: string, to: string): string | null {
  try {
    return sumFlow(items, from, to);
  } catch {
    return null;
  }
}

/** The vectors, after checking each against the reference library. */
export function seriesVectors(): unknown {
  for (const m of VERSIONS) {
    const parsed = parseDocument("methodology", m);
    if (!parsed.ok) throw new Error(`${m.name}: ${parsed.problems.join("; ")}`);
    same(m.name, methodologyDocumentErrors(m), []);
  }
  const methodologyChecks = methodologyCases.map((c) => {
    const errors = methodologyDocumentErrors(c.methodology as Methodology);
    confirm(c.name, errors, c.checks);
    return { name: c.name, methodology: c.methodology, checks: c.checks, errors };
  });
  const itemChecks = itemCases.map((c) => {
    const errors = [
      ...itemPeriodErrors(c.item, base),
      ...(c.replaced ? correctionKeepErrors(c.item, c.replaced) : []),
      ...releaseErrors(c.item as CadfItem),
    ];
    confirm(c.name, errors, c.checks);
    return { ...c, errors };
  });
  const seriesChecks = seriesCases.map((c) => {
    const asOfs = c.as_ofs ?? c.archives.map((a) => a.as_of);
    const errors: readonly SeriesFinding[] = seriesProblems({
      archives: new Map(c.archives.map((a) => [a.as_of, a.snapshots])),
      asOfs,
      methodology: (url) => VERSIONS.find((m) => urlOf(m) === url) ?? null,
    }).errors;
    confirm(
      c.name,
      errors.map((e) => e.message),
      c.checks,
    );
    return { name: c.name, as_ofs: asOfs, archives: c.archives, checks: c.checks, errors };
  });
  const readingChecks = readingCases.map((c) => {
    const items = c.items as CadfItem[];
    same(
      c.name,
      latestBySeries(items).map((i) => i.item_id),
      c.latest === null ? [] : [c.latest],
    );
    const current = items.filter((i) => !items.some((o) => o.replaces === i.item_id));
    const inEffect = withoutWithdrawn(current, items).map((i) => i.item_id);
    if (c.in_effect || items.some((i) => i.withdrawn)) same(c.name, inEffect, c.in_effect);
    if (c.periods)
      same(
        c.name,
        flowPeriods(items).map(({ item: _item, ...p }) => p),
        c.periods,
      );
    for (const r of c.sums ?? [])
      same(`${c.name} ${r.from}/${r.to}`, sumOrNull(items, r.from, r.to), r.value);
    return { ...c, in_effect: inEffect };
  });
  return {
    description:
      "Series of points and flows (SPEC 3.3, 4, 8 and 9.6; VERIFY 'Check an item' steps 7, 8 and 10 and 'Check the series'). Every item cites one of `methodologies` by its URL. `methodology_checks`: methodology documents and the checks M1 to M4 they break (a validator also refuses an invalid one by its schema). `item_checks`: items without signature and anchor, the replaced item for a correction, and the checks they break. `series_checks`: the archives a validator read, the `as_of` of every snapshot the feed has (`as_ofs`), and the checks S1 and S3 to S7 the items break together. `reading_checks`: the items of one series a reader holds, the item with its latest value, from the newest snapshot that carries it (`latest`; null when none has one), those whose value is in effect (`in_effect`: not replaced by a correction, and not taken back by a withdrawal), a flow's amount per period (`periods`) and its sum over ranges (`sums`; null where a reader refuses the range: it splits a period or covers time without data). `checks` names the check of each of `errors`, in the same order. The checks are normative, the texts of `errors` are the reference validator's.",
    feed_id: FEED,
    methodologies: VERSIONS.map((m) => ({
      url: urlOf(m),
      methodology: m,
      methodology_sha256: methodologyHash(m),
    })),
    methodology_checks: methodologyChecks,
    item_checks: itemChecks,
    series_checks: seriesChecks,
    reading_checks: readingChecks,
  };
}
