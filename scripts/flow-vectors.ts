/**
 * The flow vectors (`vectors/flows.json`): methodologies, items and series of
 * snapshots, each with the exact problems a validator reports for it (VERIFY
 * "Check an item" steps 7 and 8, and "Check the release rules" for flows).
 * The expected problems are stated here from the text, and generating the
 * file fails when the reference validator disagrees with them.
 */
import { canonicalize, type HashedItem, makeItemId } from "../src/core/index.js";
import { methodologyHash } from "../src/publisher/methodology.js";
import type { Methodology, MethodologyMetric, ReleaseRule } from "../src/publisher/types.js";
import { addDays, nextReleaseNotBefore } from "../src/rules/dates.js";
import { isFrozen, suppressionString } from "../src/rules/engine.js";
import {
  correctionPeriodErrors,
  flowSeriesProblems,
  itemPeriodErrors,
  methodologyDocumentErrors,
  parseDocument,
  type SeriesFinding,
  type SeriesSnapshot,
} from "../src/validate/index.js";

const FEED = "example-flows";
const METHODOLOGY_URL = "https://feed.example.com/methodology/flow-vectors-0.1";

const RULE: ReleaseRule = {
  schedule: "daily",
  lag_days: "0",
  round_down: null,
  never_decrease: false,
  large_change_holdout: null,
  max_share: null,
  min_contributors: null,
  freeze: false,
};

function entry(
  key: string,
  kind: MethodologyMetric["kind"],
  rule: Partial<ReleaseRule> = {},
  extra: Partial<MethodologyMetric> = {},
): MethodologyMetric {
  return {
    key,
    kind,
    unit: "count",
    profile: "equity/0.1",
    source_key: "example.widgets",
    source_params: {},
    description: `${key}, for the flow vectors.`,
    dimensions: {},
    trust: "declared",
    aggregation: "publisher",
    tags: ["publisher"],
    ...(kind === "flow" ? { series_start: "2027-01-01" } : {}),
    rule: { ...RULE, ...rule },
    ...extra,
  };
}

const POINT = "example.com/widgets_in_stock";
const SHIPPED = "example.com/widgets_shipped";
const RETURNED = "example.com/widgets_returned";
const SCRAPPED = "example.com/widgets_scrapped";
const RECALLED = "example.com/widgets_recalled";
const ISSUED = "equity/shares_issued";

const methodology: Methodology = {
  cadf_methodology: "0.2",
  name: "flow-vectors-0.1",
  feed_id: FEED,
  spec_version: "0.3",
  description:
    "Methodology of the flow vectors: one point and five flows, daily, lagged by one day, quarterly, frozen, and the equity profile's shares issued.",
  asset: { id_scheme: "registry-scoped", id: "example:all-registers", asset_class: "equity" },
  freeze_tags: [],
  metrics: [
    entry(POINT, "point"),
    entry(SHIPPED, "flow"),
    entry(RETURNED, "flow", { lag_days: "1" }),
    entry(SCRAPPED, "flow", { schedule: "quarter_start" }),
    entry(RECALLED, "flow", { freeze: true }),
    entry(ISSUED, "flow", {}, { unit: "shares" }),
  ],
};
const mSha = methodologyHash(methodology);

const boundary = (date: string) => `${date}T00:00:00Z`;

interface ItemSpec {
  metric: string;
  /** Snapshot date. */
  date: string;
  value: string;
  revision?: number;
  /** `[start date, end date)`; omitted for a point, null for a flow item without a period. */
  period?: readonly [string, string] | null;
  /** Raw boundaries, for items off the grid. */
  boundaries?: { period_start?: string; period_end?: string };
  /** Default: the last day of the period, or the snapshot date for a point. */
  valueAsOf?: string;
  /** Default: the snapshot's release time, the day after `date` at 00:31:00Z. */
  releasedAt?: string;
  replaces?: string;
}

function makeItem(spec: ItemSpec): HashedItem {
  const metric = methodology.metrics.find((m) => m.key === spec.metric);
  if (!metric) throw new Error(`no metric ${spec.metric}`);
  const frozen = isFrozen(methodology, metric);
  const period =
    spec.period === undefined || spec.period === null
      ? (spec.boundaries ?? {})
      : { period_start: boundary(spec.period[0]), period_end: boundary(spec.period[1]) };
  const valueAsOf = spec.valueAsOf ?? (spec.period ? addDays(spec.period[1], -1) : spec.date);
  return {
    item_id: makeItemId({
      feedId: FEED,
      metric: spec.metric,
      date: spec.date,
      revision: spec.revision ?? 1,
    }),
    feed_id: FEED,
    profile: metric.profile,
    asset: methodology.asset,
    metric: spec.metric,
    value: spec.value,
    unit: metric.unit,
    as_of: `${spec.date}T23:59:59Z`,
    ...period,
    dimensions: {},
    trust: metric.trust,
    release: {
      schedule: metric.rule.schedule,
      value_as_of: valueAsOf,
      released_at: spec.releasedAt ?? `${addDays(spec.date, 1)}T00:31:00Z`,
      next_release_not_before: frozen
        ? null
        : nextReleaseNotBefore(metric.rule.schedule, spec.date),
    },
    privacy: {
      visibility: "public",
      aggregation: metric.aggregation,
      suppression: suppressionString(metric.rule, frozen),
    },
    ...(spec.replaces ? { replaces: spec.replaces } : {}),
    evidence: { methodology: METHODOLOGY_URL, methodology_sha256: mSha },
  };
}

/* Methodology checks (M1 to M3) ------------------------------------- */

function withEntries(metrics: unknown[]): unknown {
  return { ...methodology, name: "flow-vectors-m", metrics };
}

const methodologyCases: { name: string; methodology: unknown; errors: string[] }[] = [
  { name: "valid: points and flows", methodology, errors: [] },
  {
    name: "M1: an entry without a kind",
    methodology: withEntries([{ ...entry(POINT, "point"), kind: undefined }]),
    errors: [`${POINT}: kind must be point or flow`],
  },
  {
    name: "M1: a profile key whose kind is not the profile's",
    methodology: withEntries([entry("equity/holders_count", "flow")]),
    errors: ["equity/holders_count: kind flow is not the profile's point (equity/0.1)"],
  },
  {
    name: "M1: a profile key whose unit is not the profile's",
    methodology: withEntries([entry(ISSUED, "flow")]),
    errors: [`${ISSUED}: unit count is not the profile's shares (equity/0.1)`],
  },
  {
    name: "M2: a flow without series_start",
    methodology: withEntries([{ ...entry(SHIPPED, "flow"), series_start: undefined }]),
    errors: [`${SHIPPED}: a flow needs series_start`],
  },
  {
    name: "M2: a flow with never_decrease",
    methodology: withEntries([entry(SHIPPED, "flow", { never_decrease: true })]),
    errors: [`${SHIPPED}: never_decrease is defined on points and must be off on a flow`],
  },
  {
    name: "M2: a flow with max_share",
    methodology: withEntries([entry(SHIPPED, "flow", { max_share: "0.3" })]),
    errors: [`${SHIPPED}: max_share is defined on points and must be off on a flow`],
  },
  {
    name: "M2: a flow with a large-change holdout",
    methodology: withEntries([
      entry(SHIPPED, "flow", {
        large_change_holdout: {
          threshold_by: null,
          steps: [{ at_least: "0", threshold: "10" }],
          exempt: [],
        },
      }),
    ]),
    errors: [`${SHIPPED}: large_change_holdout is defined on points and must be off on a flow`],
  },
  {
    name: "M3: threshold_by names a flow",
    methodology: withEntries([
      entry(POINT, "point", {
        large_change_holdout: {
          threshold_by: SHIPPED,
          steps: [{ at_least: "0", threshold: "10" }],
          exempt: [],
        },
      }),
      entry(SHIPPED, "flow"),
    ]),
    errors: [`${POINT}: threshold_by names the flow ${SHIPPED}`],
  },
  {
    name: "M3: threshold_by names no entry",
    methodology: withEntries([
      entry(POINT, "point", {
        large_change_holdout: {
          threshold_by: "example.com/widgets_painted",
          steps: [{ at_least: "0", threshold: "10" }],
          exempt: [],
        },
      }),
    ]),
    errors: [`${POINT}: threshold_by names unknown metric example.com/widgets_painted`],
  },
];

/* Item checks (I1 to I5) -------------------------------------------- */

const D = "2027-01-05";
const shippedOn = (extra: Partial<ItemSpec> = {}) =>
  makeItem({ metric: SHIPPED, date: D, value: "12", period: [D, addDays(D, 1)], ...extra });
const released = shippedOn();

const itemCases: {
  name: string;
  item: HashedItem;
  replaced?: HashedItem;
  errors: string[];
}[] = [
  { name: "valid: a daily flow", item: released, errors: [] },
  {
    name: "valid: a point",
    item: makeItem({ metric: POINT, date: D, value: "340" }),
    errors: [],
  },
  {
    name: "valid: a flow over several days",
    item: shippedOn({ period: ["2027-01-02", addDays(D, 1)] }),
    errors: [],
  },
  {
    name: "valid: a lagged flow",
    item: makeItem({ metric: RETURNED, date: D, value: "2", period: ["2027-01-04", D] }),
    errors: [],
  },
  {
    name: "valid: equity/shares_issued",
    item: makeItem({ metric: ISSUED, date: D, value: "25000", period: [D, addDays(D, 1)] }),
    errors: [],
  },
  {
    name: "valid: a correction with the same period",
    item: shippedOn({ revision: 2, value: "13", replaces: released.item_id }),
    replaced: released,
    errors: [],
  },
  {
    name: "I1: a point with a period",
    item: makeItem({ metric: POINT, date: D, value: "340", period: [D, addDays(D, 1)] }),
    errors: [`${POINT} is a point and must not carry a period`],
  },
  {
    name: "I1: a flow without a period",
    item: shippedOn({ period: null }),
    errors: [`${SHIPPED} is a flow and needs period_start and period_end`],
  },
  {
    name: "I1: a flow with period_start only",
    item: shippedOn({ period: null, boundaries: { period_start: boundary(D) } }),
    errors: [`${SHIPPED} is a flow and needs period_start and period_end`],
  },
  {
    name: "I2: a boundary that is not midnight",
    item: shippedOn({
      period: null,
      boundaries: { period_start: `${D}T00:00:01Z`, period_end: boundary(addDays(D, 1)) },
    }),
    errors: [`period ${D}T00:00:01Z/2027-01-06T00:00:00Z is not on the UTC-midnight grid`],
  },
  {
    name: "I2: a fractional boundary",
    item: shippedOn({
      period: null,
      boundaries: { period_start: `${D}T00:00:00.000Z`, period_end: boundary(addDays(D, 1)) },
    }),
    errors: [`period ${D}T00:00:00.000Z/2027-01-06T00:00:00Z is not on the UTC-midnight grid`],
  },
  {
    name: "I2: a boundary on a day that does not exist",
    item: shippedOn({
      period: null,
      boundaries: { period_start: "2027-02-30T00:00:00Z", period_end: boundary(addDays(D, 1)) },
    }),
    errors: ["period 2027-02-30T00:00:00Z/2027-01-06T00:00:00Z is not on the UTC-midnight grid"],
  },
  {
    name: "I2: an empty period",
    item: shippedOn({ period: [D, D] }),
    errors: [`period ${boundary(D)}/${boundary(D)} is empty or reversed`],
  },
  {
    name: "I2: a reversed period",
    item: shippedOn({ period: [addDays(D, 1), D] }),
    errors: [`period 2027-01-06T00:00:00Z/${boundary(D)} is empty or reversed`],
  },
  {
    name: "I3: a period that ends after the snapshot's cutoff",
    item: shippedOn({ period: [D, addDays(D, 2)] }),
    errors: ["period_end 2027-01-07T00:00:00Z is after the snapshot cutoff 2027-01-06T00:00:00Z"],
  },
  {
    name: "I3: a period that starts before series_start",
    item: shippedOn({ period: ["2026-12-31", addDays(D, 1)] }),
    errors: ["period_start 2026-12-31T00:00:00Z is before series_start 2027-01-01"],
  },
  {
    name: "I4: value_as_of is not the period's last day",
    item: shippedOn({ valueAsOf: "2027-01-04" }),
    errors: [
      `value_as_of 2027-01-04 is not the last day of period ${boundary(D)}/2027-01-06T00:00:00Z`,
    ],
  },
  {
    name: "I5: a correction that moved the period",
    item: shippedOn({
      revision: 2,
      value: "13",
      replaces: released.item_id,
      period: ["2027-01-04", addDays(D, 1)],
    }),
    replaced: released,
    errors: [
      `correction ${makeItemId({ feedId: FEED, metric: SHIPPED, date: D, revision: 2 })} changed the period of ${released.item_id}`,
    ],
  },
];

/* Series checks (S1 to S4) ------------------------------------------ */

interface SeriesDate {
  date: string;
  snapshots: SeriesSnapshot[];
}

/** One snapshot of `date`: its items and the record time of its declaration. */
function snapshot(
  date: string,
  items: HashedItem[],
  opts: { revision?: number; recordTime?: string } = {},
): SeriesSnapshot {
  return {
    revision: String(opts.revision ?? 1),
    declaration: { record_time: opts.recordTime ?? `${addDays(date, 1)}T00:31:10Z` },
    items,
  };
}

/** Revision 1 of `date` with `flows`, or else the point alone: a snapshot has at least one item. */
function day(date: string, ...flows: HashedItem[]): SeriesDate {
  const items = flows.length > 0 ? flows : [makeItem({ metric: POINT, date, value: "340" })];
  return { date, snapshots: [snapshot(date, items)] };
}

/** A release of `metric` on `date` over `[start, end)`. */
const rel = (metric: string, date: string, start: string, end: string, value: string) =>
  makeItem({ metric, date, value, period: [start, end] });

/** A hold of `release` on `date`: its period and release, with this snapshot's id and as_of. */
const hold = (release: HashedItem, date: string, value?: string) =>
  makeItem({
    metric: release.metric,
    date,
    value: value ?? release.value,
    period: [
      (release.period_start as string).slice(0, 10),
      (release.period_end as string).slice(0, 10),
    ],
    releasedAt: release.release.released_at,
  });

const s1 = rel(SHIPPED, "2027-01-01", "2027-01-01", "2027-01-02", "4");
const s2 = rel(SHIPPED, "2027-01-02", "2027-01-02", "2027-01-03", "7");
const s3 = rel(SHIPPED, "2027-01-03", "2027-01-03", "2027-01-04", "5");
/** A correction of `s1`, released at `releasedAt` and recorded 30 seconds later. */
const correctS1 = (releasedAt: string) => ({
  item: makeItem({
    metric: SHIPPED,
    date: "2027-01-01",
    revision: 2,
    value: "6",
    period: ["2027-01-01", "2027-01-02"],
    releasedAt,
    replaces: s1.item_id,
  }),
  recordTime: releasedAt.replace(":00Z", ":30Z"),
});
/** Corrected before the hold of 2027-01-02 was published, and after it. */
const early = correctS1("2027-01-02T12:00:00Z");
const late = correctS1("2027-01-03T12:00:00Z");
/** 2027-01-01 with `s1`, then its correction as revision 2. */
const corrected = (c: { item: HashedItem; recordTime: string }): SeriesDate => ({
  date: "2027-01-01",
  snapshots: [
    snapshot("2027-01-01", [s1]),
    snapshot("2027-01-01", [c.item], { revision: 2, recordTime: c.recordTime }),
  ],
});
const name = (metric: string, date: string, revision = 1) =>
  makeItemId({ feedId: FEED, metric, date, revision });

const seriesCases: {
  name: string;
  snapshot_dates?: string[];
  archives: SeriesDate[];
  errors: SeriesFinding[];
  warnings: SeriesFinding[];
}[] = [
  {
    name: "valid: a daily flow from its series_start",
    archives: [
      day("2026-12-31"),
      day("2027-01-01", s1),
      day("2027-01-02", s2),
      day("2027-01-03", s3),
    ],
    errors: [],
    warnings: [],
  },
  {
    name: "valid: a held flow",
    archives: [day("2026-12-31"), day("2027-01-01", s1), day("2027-01-02", hold(s1, "2027-01-02"))],
    errors: [],
    warnings: [],
  },
  {
    name: "valid: a release after a two-day hold covers the time since",
    archives: [
      day("2027-01-01", s1),
      day("2027-01-02", hold(s1, "2027-01-02")),
      day("2027-01-03", hold(s1, "2027-01-03")),
      day("2027-01-04", rel(SHIPPED, "2027-01-04", "2027-01-02", "2027-01-05", "16")),
    ],
    errors: [],
    warnings: [],
  },
  {
    name: "valid: a flow lagged by one day starts on the day after its series_start",
    snapshot_dates: ["2027-01-01", "2027-01-02", "2027-01-03"],
    archives: [
      day("2027-01-01"),
      day("2027-01-02", rel(RETURNED, "2027-01-02", "2027-01-01", "2027-01-02", "1")),
      day("2027-01-03", rel(RETURNED, "2027-01-03", "2027-01-02", "2027-01-03", "3")),
    ],
    errors: [],
    warnings: [],
  },
  {
    name: "valid: a quarterly flow releases on the quarter's last day only",
    archives: [
      day("2027-03-30"),
      day("2027-03-31", rel(SCRAPPED, "2027-03-31", "2027-01-01", "2027-04-01", "9")),
      day(
        "2027-04-01",
        hold(rel(SCRAPPED, "2027-03-31", "2027-01-01", "2027-04-01", "9"), "2027-04-01"),
      ),
    ],
    errors: [],
    warnings: [],
  },
  {
    name: "valid: a correction keeps the period, and a later hold repeats the corrected value",
    archives: [corrected(early), day("2027-01-02", hold(early.item, "2027-01-02"))],
    errors: [],
    warnings: [],
  },
  {
    name: "valid: a hold published before a correction keeps the earlier value",
    archives: [
      corrected(late),
      day("2027-01-02", hold(s1, "2027-01-02")),
      day("2027-01-03", hold(late.item, "2027-01-03")),
    ],
    errors: [],
    warnings: [],
  },
  {
    name: "valid: equity/shares_issued",
    archives: [
      day("2026-12-31"),
      day("2027-01-01", rel(ISSUED, "2027-01-01", "2027-01-01", "2027-01-02", "25000")),
      day("2027-01-02", rel(ISSUED, "2027-01-02", "2027-01-02", "2027-01-03", "0")),
    ],
    errors: [],
    warnings: [],
  },
  {
    name: "not checked: a snapshot between two read ones was not read",
    snapshot_dates: ["2027-01-01", "2027-01-02", "2027-01-03"],
    archives: [day("2027-01-01", s1), day("2027-01-03", s3)],
    errors: [],
    warnings: [
      {
        subject: SHIPPED,
        message: `series ${SHIPPED} not checked between 2027-01-01 and 2027-01-03`,
      },
    ],
  },
  {
    name: "S1: the first release does not start at series_start",
    archives: [day("2027-01-01"), day("2027-01-02", s2)],
    errors: [
      {
        subject: s2.item_id,
        message: `flow ${SHIPPED} first released 2027-01-02T00:00:00Z/2027-01-03T00:00:00Z, not from its series_start 2027-01-01`,
      },
    ],
    warnings: [],
  },
  {
    name: "S2: a gap",
    archives: [
      day("2026-12-31"),
      day("2027-01-01", s1),
      day("2027-01-02", hold(s1, "2027-01-02")),
      day("2027-01-03", s3),
    ],
    errors: [
      {
        subject: s3.item_id,
        message: `flow ${SHIPPED} released 2027-01-03T00:00:00Z/2027-01-04T00:00:00Z but the previous period ended 2027-01-02T00:00:00Z`,
      },
    ],
    warnings: [],
  },
  {
    name: "S2: an overlap",
    archives: [
      day("2026-12-31"),
      day("2027-01-01", s1),
      day("2027-01-02", rel(SHIPPED, "2027-01-02", "2027-01-01", "2027-01-03", "11")),
    ],
    errors: [
      {
        subject: name(SHIPPED, "2027-01-02"),
        message: `flow ${SHIPPED} released 2027-01-01T00:00:00Z/2027-01-03T00:00:00Z but the previous period ended 2027-01-02T00:00:00Z`,
      },
    ],
    warnings: [],
  },
  {
    name: "S2: a hold that changed its period",
    archives: [
      day("2026-12-31"),
      day("2027-01-01", s1),
      day(
        "2027-01-02",
        makeItem({
          metric: SHIPPED,
          date: "2027-01-02",
          value: s1.value,
          period: ["2027-01-01", "2027-01-03"],
          releasedAt: s1.release.released_at,
        }),
      ),
    ],
    errors: [
      { subject: name(SHIPPED, "2027-01-02"), message: `held flow ${SHIPPED} changed its period` },
    ],
    warnings: [],
  },
  {
    name: "S2: a hold that repeats a value never published",
    archives: [
      day("2026-12-31"),
      day("2027-01-01", s1),
      day("2027-01-02", hold(s1, "2027-01-02", "5")),
    ],
    errors: [
      {
        subject: name(SHIPPED, "2027-01-02"),
        message: `held flow ${SHIPPED} repeats a value never published for 2027-01-01T00:00:00Z/2027-01-02T00:00:00Z`,
      },
    ],
    warnings: [],
  },
  {
    name: "S2: a hold that repeats a correction published after it",
    archives: [
      day("2026-12-31"),
      corrected(late),
      day("2027-01-02", hold(late.item, "2027-01-02")),
    ],
    errors: [
      {
        subject: name(SHIPPED, "2027-01-02"),
        message: `held flow ${SHIPPED} repeats a value never published for 2027-01-01T00:00:00Z/2027-01-02T00:00:00Z`,
      },
    ],
    warnings: [],
  },
  {
    name: "S3: a release that does not end at the end of its value date",
    archives: [
      day("2027-01-01"),
      day("2027-01-02", rel(RETURNED, "2027-01-02", "2027-01-01", "2027-01-03", "4")),
    ],
    errors: [
      {
        subject: name(RETURNED, "2027-01-02"),
        message: `flow ${RETURNED} released 2027-01-01T00:00:00Z/2027-01-03T00:00:00Z on 2027-01-02, but its rule ends that period at 2027-01-02T00:00:00Z`,
      },
    ],
    warnings: [],
  },
  {
    name: "S4: a quarterly flow released on another day",
    archives: [
      day("2027-01-14"),
      day("2027-01-15", rel(SCRAPPED, "2027-01-15", "2027-01-01", "2027-01-16", "2")),
    ],
    errors: [
      {
        subject: name(SCRAPPED, "2027-01-15"),
        message: `flow ${SCRAPPED} released 2027-01-01T00:00:00Z/2027-01-16T00:00:00Z on 2027-01-15, which its schedule quarter_start does not release on`,
      },
    ],
    warnings: [],
  },
  {
    name: "S4: a frozen flow released",
    archives: [
      day("2026-12-31"),
      day("2027-01-01", rel(RECALLED, "2027-01-01", "2027-01-01", "2027-01-02", "1")),
    ],
    errors: [
      {
        subject: name(RECALLED, "2027-01-01"),
        message: `flow ${RECALLED} released 2027-01-01T00:00:00Z/2027-01-02T00:00:00Z on 2027-01-01 while frozen`,
      },
    ],
    warnings: [],
  },
];

function same(what: string, got: unknown, expected: unknown): void {
  if (canonicalize(got) !== canonicalize(expected))
    throw new Error(
      `${what}: the validator reports ${canonicalize(got)}, the vector states ${canonicalize(expected)}`,
    );
}

/** The vectors, after checking each against the reference validator. */
export function flowVectors(): unknown {
  const parsed = parseDocument("methodology", methodology);
  if (!parsed.ok) throw new Error(`flow vector methodology: ${parsed.problems.join("; ")}`);
  same("flow vector methodology", methodologyDocumentErrors(methodology), []);
  for (const c of methodologyCases)
    same(c.name, methodologyDocumentErrors(c.methodology as Methodology), c.errors);
  for (const c of itemCases)
    same(
      c.name,
      [
        ...itemPeriodErrors(c.item, methodology),
        ...(c.replaced ? correctionPeriodErrors(c.item, c.replaced) : []),
      ],
      c.errors,
    );
  for (const c of seriesCases) {
    const got = flowSeriesProblems({
      archives: new Map(c.archives.map((d) => [d.date, d.snapshots])),
      ...(c.snapshot_dates ? { snapshotDates: c.snapshot_dates } : {}),
      methodology: (url) => (url === METHODOLOGY_URL ? methodology : null),
    });
    same(c.name, got, { errors: c.errors, warnings: c.warnings });
  }
  return {
    description:
      "Flow checks (SPEC 3.3, 4.4 and 8; VERIFY 'Check an item' steps 7 and 8, and 'Check the release rules'). Every item cites `methodology` at `methodology_url`. `methodology_checks`: methodology documents and the problems M1 to M3 find (a conforming validator also refuses an invalid one by its schema). `item_checks`: items without signature or anchor, the replaced item for a correction, and the problems I1 to I5 find. `series_checks`: the archives a validator read, by date (each snapshot's revision, its declaration's record_time and its items), every snapshot date of the feed when its log is known (`snapshot_dates`), and the problems S1 to S4 find over consecutive snapshots read, by item id (warnings by series). Problems are listed in the order the reference validator reports them; the texts are those of VERIFY.",
    feed_id: FEED,
    methodology_url: METHODOLOGY_URL,
    methodology,
    methodology_sha256: mSha,
    methodology_checks: methodologyCases,
    item_checks: itemCases,
    series_checks: seriesCases,
  };
}
