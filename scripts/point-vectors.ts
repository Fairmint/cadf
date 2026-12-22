/**
 * The point vectors (`vectors/points.json`): point series over consecutive
 * snapshots, each with the exact warnings P1 to P6 give (VERIFY "Check the
 * release rules"). The expected warnings are stated here from the text, and
 * generating the file fails when the reference validator disagrees with them.
 */
import { canonicalize, type HashedItem, makeItemId } from "../src/core/index.js";
import { methodologyHash } from "../src/publisher/methodology.js";
import type { Methodology, MethodologyMetric, ReleaseRule } from "../src/publisher/types.js";
import { addDays, lagDays, nextReleaseNotBefore } from "../src/rules/dates.js";
import { isFrozen, suppressionString } from "../src/rules/engine.js";
import {
  methodologyDocumentErrors,
  parseDocument,
  pointSeriesWarnings,
  type SeriesFinding,
  type SeriesSnapshot,
} from "../src/validate/index.js";

const FEED = "example-points";

const STOCK = "example.com/widgets_in_stock";
const WEIGHT = "example.com/widgets_weight";
const PRICE = "example.com/widgets_price";
const VALUE = "example.com/widgets_value";
const MADE = "example.com/widgets_made_total";
const BUYERS = "example.com/widgets_buyers_count";
const RECALLED = "example.com/widgets_recalled";

function entry(key: string, unit: string, rule: Partial<ReleaseRule> = {}): MethodologyMetric {
  return {
    key,
    kind: "point",
    unit,
    profile: "equity/0.1",
    source_key: "example.widgets",
    source_params: {},
    description: `${key}, for the point vectors.`,
    dimensions: {},
    trust: "declared",
    aggregation: "publisher",
    tags: ["publisher"],
    rule: {
      schedule: "daily",
      lag_days: "0",
      round_down: null,
      never_decrease: false,
      large_change_holdout: null,
      max_share: null,
      min_contributors: null,
      freeze: false,
      ...rule,
    },
  };
}

interface Version {
  readonly url: string;
  readonly methodology: Methodology;
}

function version(name: string, description: string, metrics: MethodologyMetric[]): Version {
  return {
    url: `https://feed.example.com/methodology/${name}`,
    methodology: {
      cadf_methodology: "0.2",
      name,
      feed_id: FEED,
      spec_version: "0.3",
      description,
      asset: { id_scheme: "registry-scoped", id: "example:all-registers", asset_class: "equity" },
      freeze_tags: [],
      metrics,
    },
  };
}

const V1 = version(
  "point-vectors-0.1",
  "Methodology of the point vectors: daily points with no other part, rounded, lagged by two days, never decreasing, gated by min_contributors, and frozen, and one quarterly point.",
  [
    entry(STOCK, "count"),
    entry(WEIGHT, "count", { round_down: "1000" }),
    entry(PRICE, "usd", { lag_days: "2" }),
    entry(VALUE, "usd", { schedule: "quarter_start", round_down: "100" }),
    entry(MADE, "count", { never_decrease: true }),
    entry(BUYERS, "count", { min_contributors: "2" }),
    entry(RECALLED, "count", { freeze: true }),
  ],
);

/** V1 with some rules replaced, and some series given a `series_start`. */
const changed = (
  name: string,
  description: string,
  rules: Record<string, Partial<ReleaseRule>>,
  seriesStart: Record<string, string> = {},
) =>
  version(
    name,
    description,
    V1.methodology.metrics.map((m) => {
      const start = seriesStart[m.key];
      return {
        ...m,
        ...(start !== undefined ? { series_start: start } : {}),
        rule: { ...m.rule, ...rules[m.key] },
      };
    }),
  );
const V2 = changed(
  "point-vectors-0.2",
  "The point vectors' methodology, with widgets_in_stock lagged by one day, widgets_weight frozen, widgets_made_total allowed to decrease, and widgets_buyers_count also rounded.",
  {
    [STOCK]: { lag_days: "1" },
    [WEIGHT]: { freeze: true },
    [MADE]: { never_decrease: false },
    [BUYERS]: { round_down: "10" },
  },
);
const V3 = changed(
  "point-vectors-0.3",
  "The point vectors' methodology, with widgets_in_stock lagged by two days, rounded, and not computed for a value date before 2027-01-02.",
  { [STOCK]: { lag_days: "2", round_down: "100" } },
  { [STOCK]: "2027-01-02" },
);
const V4 = changed(
  "point-vectors-0.4",
  "The point vectors' methodology, with widgets_value lagged by one day.",
  { [VALUE]: { lag_days: "1" } },
);
const VERSIONS = [V1, V2, V3, V4];

interface ItemSpec {
  revision?: number;
  valueAsOf?: string;
  releasedAt?: string;
  next?: string | null;
  version?: Version;
}

/** A release of `metric` on `date` as its rule makes one, with what `spec` changes. */
function release(metric: string, date: string, value: string, spec: ItemSpec = {}): HashedItem {
  const v = spec.version ?? V1;
  const m = v.methodology.metrics.find((x) => x.key === metric);
  if (!m) throw new Error(`no metric ${metric} in ${v.methodology.name}`);
  const frozen = isFrozen(v.methodology, m);
  const revision = spec.revision ?? 1;
  return {
    item_id: makeItemId({ feedId: FEED, metric, date, revision }),
    feed_id: FEED,
    profile: m.profile,
    asset: v.methodology.asset,
    metric,
    value,
    unit: m.unit,
    as_of: `${date}T23:59:59Z`,
    dimensions: {},
    trust: m.trust,
    release: {
      schedule: m.rule.schedule,
      value_as_of: spec.valueAsOf ?? addDays(date, -lagDays(m.rule)),
      released_at: spec.releasedAt ?? `${addDays(date, 1)}T00:31:00Z`,
      next_release_not_before:
        spec.next !== undefined
          ? spec.next
          : frozen
            ? null
            : nextReleaseNotBefore(m.rule.schedule, date),
    },
    privacy: {
      visibility: "public",
      aggregation: m.aggregation,
      suppression: suppressionString(m.rule, frozen),
    },
    ...(revision > 1 ? { replaces: makeItemId({ feedId: FEED, metric, date, revision: 1 }) } : {}),
    evidence: { methodology: v.url, methodology_sha256: methodologyHash(v.methodology) },
  };
}

/** A hold of `last` on `date`: its value and release times, with this snapshot's id and as_of. */
const hold = (last: HashedItem, date: string, spec: ItemSpec & { value?: string } = {}) =>
  release(last.metric, date, spec.value ?? last.value, {
    valueAsOf: last.release.value_as_of,
    releasedAt: last.release.released_at,
    ...spec,
  });

interface ArchiveDate {
  date: string;
  snapshots: SeriesSnapshot[];
}

/** The archive of a date: revision 1 with `item`, then each correction, recorded 30 s after its release. */
function day(date: string, item: HashedItem | null, ...corrections: HashedItem[]): ArchiveDate {
  return {
    date,
    snapshots: [
      {
        revision: "1",
        declaration: { record_time: `${addDays(date, 1)}T00:31:10Z` },
        items: item ? [item] : [],
      },
      ...corrections.map((c, i) => ({
        revision: String(i + 2),
        declaration: { record_time: c.release.released_at.replace(":00Z", ":30Z") },
        items: [c],
      })),
    ],
  };
}

const quarterly = release(VALUE, "2026-12-31", "1200");
const correctedQuarter = release(VALUE, "2026-12-31", "1300", {
  revision: 2,
  releasedAt: "2027-01-02T12:00:00Z",
});
/** A correction of `quarterly` under a methodology with another lag. */
const laterLag = release(VALUE, "2026-12-31", "1300", {
  revision: 2,
  releasedAt: "2027-01-02T12:00:00Z",
  valueAsOf: "2026-12-30",
  version: V4,
});
const madeCorrected = release(MADE, "2027-01-01", "80", {
  revision: 2,
  releasedAt: "2027-01-02T12:00:00Z",
});
const stock1 = release(STOCK, "2027-01-01", "340");
const stock0 = release(STOCK, "2026-12-31", "340");
const correctedStock0 = release(STOCK, "2026-12-31", "355", {
  revision: 2,
  releasedAt: "2027-01-02T12:00:00Z",
});
const correctedStock = release(STOCK, "2027-01-01", "355", {
  revision: 2,
  releasedAt: "2027-01-03T12:00:00Z",
});
/** A correction of `stock1` recorded after the snapshot for 3 January. */
const correctedLate = release(STOCK, "2027-01-01", "360", {
  revision: 2,
  releasedAt: "2027-01-05T12:00:00Z",
});
const stock2 = release(STOCK, "2027-01-02", "340");
const weight1 = release(WEIGHT, "2027-01-01", "5000");
const recalled = release(RECALLED, "2026-12-31", "7", { next: null });

const HELD = (metric: string) =>
  `held point ${metric} does not repeat the latest revision of its last release published before it`;

const cases: {
  name: string;
  /** Every snapshot date of the feed; left out, the dates of `archives` are all of them. */
  snapshot_dates?: string[];
  archives: ArchiveDate[];
  warnings: SeriesFinding[];
  /** The check of each warning, in order. */
  checks: string[];
}[] = [
  {
    name: "valid: a daily point releases on every snapshot, up or down",
    archives: [
      day("2027-01-01", release(STOCK, "2027-01-01", "340")),
      day("2027-01-02", release(STOCK, "2027-01-02", "335")),
      day("2027-01-03", release(STOCK, "2027-01-03", "335")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a daily point held on a day whose value could not be computed",
    archives: [
      day("2027-01-02", stock2),
      day("2027-01-03", hold(stock2, "2027-01-03")),
      day("2027-01-04", release(STOCK, "2027-01-04", "350")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a point absent before its first release",
    archives: [
      day("2027-01-01", null),
      day("2027-01-02", stock2),
      day("2027-01-03", hold(stock2, "2027-01-03")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a point lagged by two days",
    archives: [
      day("2027-01-01", release(PRICE, "2027-01-01", "12.5")),
      day("2027-01-02", release(PRICE, "2027-01-02", "12.75")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a quarterly point releases on the quarter's last day and holds between",
    archives: [
      day("2026-12-31", quarterly),
      day("2027-01-01", hold(quarterly, "2027-01-01")),
      day("2027-01-02", hold(quarterly, "2027-01-02")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a hold published before a correction keeps the value, and one published after it repeats the corrected one",
    archives: [
      day("2026-12-31", quarterly, correctedQuarter),
      day("2027-01-01", hold(quarterly, "2027-01-01")),
      day("2027-01-02", hold(correctedQuarter, "2027-01-02")),
      day("2027-01-03", hold(correctedQuarter, "2027-01-03")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: under never_decrease, a correction lowers the value the next release compares with",
    archives: [
      day("2027-01-01", release(MADE, "2027-01-01", "100"), madeCorrected),
      day("2027-01-02", release(MADE, "2027-01-02", "90")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: an unmet min_contributors releases the value before it, rounded or not, with a new value_as_of",
    archives: [
      day("2027-01-01", release(BUYERS, "2027-01-01", "47")),
      day("2027-01-02", release(BUYERS, "2027-01-02", "47", { version: V2 })),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a new methodology freezes a point, which then holds",
    archives: [
      day("2027-01-01", weight1),
      day("2027-01-02", hold(weight1, "2027-01-02", { version: V2 })),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a new methodology drops never_decrease and raises lag_days; each release follows its own",
    archives: [
      {
        date: "2027-01-01",
        snapshots: [
          {
            revision: "1",
            declaration: { record_time: "2027-01-02T00:31:10Z" },
            items: [release(MADE, "2027-01-01", "100"), release(STOCK, "2027-01-01", "340")],
          },
        ],
      },
      {
        date: "2027-01-02",
        snapshots: [
          {
            revision: "1",
            declaration: { record_time: "2027-01-03T00:31:10Z" },
            items: [
              release(MADE, "2027-01-02", "90", { version: V2 }),
              release(STOCK, "2027-01-02", "341", { version: V2 }),
            ],
          },
        ],
      },
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "valid: a new methodology raises lag_days and rounds; a hold that reaches the raised value date is still a hold, not a release that is not rounded",
    archives: [
      day("2027-01-01", stock1),
      day("2027-01-02", hold(stock1, "2027-01-02", { version: V3 })),
      // The value date is 2027-01-01 here, the date of the value held.
      day("2027-01-03", hold(stock1, "2027-01-03", { version: V3 })),
      day("2027-01-04", release(STOCK, "2027-01-04", "300", { version: V3 })),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "not checked: a hold that repeats the replaced value and may have been decided before the correction, though another date was corrected in between",
    archives: [
      day("2026-12-31", quarterly, correctedQuarter),
      {
        date: "2027-01-01",
        snapshots: [
          {
            revision: "1",
            declaration: { record_time: "2027-01-02T00:31:10Z" },
            items: [hold(quarterly, "2027-01-01"), stock1],
          },
          {
            // Recorded after the correction above. The snapshot before the next is still revision 1.
            revision: "2",
            declaration: { record_time: "2027-01-02T18:00:30Z" },
            items: [
              release(STOCK, "2027-01-01", "350", {
                revision: 2,
                releasedAt: "2027-01-02T18:00:00Z",
              }),
            ],
          },
        ],
      },
      {
        date: "2027-01-02",
        snapshots: [
          {
            revision: "1",
            declaration: { record_time: "2027-01-03T00:31:10Z" },
            items: [hold(quarterly, "2027-01-02"), stock2],
          },
        ],
      },
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "not checked: a hold whose last release is in a snapshot that was not read",
    snapshot_dates: ["2026-12-31", "2027-01-01", "2027-01-02"],
    archives: [
      day("2027-01-01", hold(quarterly, "2027-01-01")),
      day("2027-01-02", hold(correctedQuarter, "2027-01-02")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "not checked: two holds of one release that was not read carry different values; a correction with the same released_at can lie between them",
    snapshot_dates: ["2026-12-31", "2027-01-01", "2027-01-02"],
    archives: [
      day("2027-01-01", hold(quarterly, "2027-01-01")),
      day("2027-01-02", hold(quarterly, "2027-01-02", { value: "1300" })),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "not checked: a hold repeats a correction of an item whose methodology was not read, with the value date of today's release under a new lag_days and round_down",
    archives: [
      day(
        "2027-01-01",
        {
          ...stock1,
          evidence: {
            ...stock1.evidence,
            methodology: "https://feed.example.com/methodology/point-vectors-0.0",
          },
        },
        correctedStock,
      ),
      day("2027-01-02", hold(stock1, "2027-01-02", { version: V3 })),
      day("2027-01-03", hold(correctedStock, "2027-01-03", { version: V3 })),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "not checked: a hold repeats a correction, not read, of a release that was not read, with the value date of today's release under a new lag_days and round_down",
    snapshot_dates: ["2026-12-31", "2027-01-01", "2027-01-02"],
    archives: [
      day("2027-01-01", hold(stock0, "2027-01-01", { version: V3 })),
      // Released after the snapshot of 2027-01-01 was recorded, as a release of today would be.
      day("2027-01-02", hold(correctedStock0, "2027-01-02", { version: V3 })),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "not checked: a hold recorded just after a correction still repeats the replaced value; it can have been decided before",
    archives: [
      day("2026-12-31", quarterly, correctedQuarter),
      day("2027-01-01", hold(quarterly, "2027-01-01")),
      day("2027-01-02", hold(quarterly, "2027-01-02")),
    ],
    warnings: [],
    checks: [],
  },
  {
    name: "P1: a released value that is not rounded",
    archives: [day("2027-01-01", release(WEIGHT, "2027-01-01", "1234.5"))],
    warnings: [
      {
        subject: release(WEIGHT, "2027-01-01", "0").item_id,
        message: `point ${WEIGHT} released 1234.5 on 2027-01-01, which is not a multiple of 1000`,
      },
    ],
    checks: ["P1"],
  },
  {
    name: "P1: a value under a raised lag that does not repeat the last release",
    archives: [
      day("2027-01-01", stock1),
      day("2027-01-02", hold(stock1, "2027-01-02", { version: V3 })),
      day("2027-01-03", release(STOCK, "2027-01-03", "340", { version: V3 })),
    ],
    warnings: [
      {
        subject: release(STOCK, "2027-01-03", "0").item_id,
        message: `point ${STOCK} released 340 on 2027-01-03, which is not a multiple of 100`,
      },
    ],
    checks: ["P1"],
  },
  {
    name: "P2: a lagged point released with the snapshot's own date",
    archives: [
      day("2027-01-01", release(PRICE, "2027-01-01", "12.5")),
      day("2027-01-02", release(PRICE, "2027-01-02", "12.75", { valueAsOf: "2027-01-02" })),
    ],
    warnings: [
      {
        subject: release(PRICE, "2027-01-02", "0").item_id,
        message: `point ${PRICE} released the value of 2027-01-02 on 2027-01-02, but its rule releases the value of 2026-12-31`,
      },
    ],
    checks: ["P2"],
  },
  {
    name: "P2: a daily point released with a value_as_of two months back",
    archives: [
      day("2027-01-01", release(STOCK, "2027-01-01", "340")),
      day("2027-01-02", release(STOCK, "2027-01-02", "290", { valueAsOf: "2026-11-02" })),
    ],
    warnings: [
      {
        subject: stock2.item_id,
        message: `point ${STOCK} released the value of 2026-11-02 on 2027-01-02, but its rule releases the value of 2027-01-02`,
      },
    ],
    checks: ["P2"],
  },
  {
    name: "P3: a quarterly point released on another day",
    archives: [
      day("2026-12-31", quarterly),
      day("2027-01-01", release(VALUE, "2027-01-01", "1400")),
    ],
    warnings: [
      {
        subject: release(VALUE, "2027-01-01", "0").item_id,
        message: `point ${VALUE} released on 2027-01-01, which its schedule quarter_start does not release on`,
      },
    ],
    checks: ["P3"],
  },
  {
    name: "P3: a frozen point released",
    archives: [
      day("2027-01-01", weight1),
      day("2027-01-02", release(WEIGHT, "2027-01-02", "6000", { version: V2 })),
    ],
    warnings: [
      {
        subject: release(WEIGHT, "2027-01-02", "0").item_id,
        message: `point ${WEIGHT} released on 2027-01-02 while frozen`,
      },
    ],
    checks: ["P3"],
  },
  {
    name: "P3: a correction that cites a methodology freezing the metric",
    archives: [
      day(
        "2027-01-01",
        weight1,
        release(WEIGHT, "2027-01-01", "4000", {
          revision: 2,
          releasedAt: "2027-01-02T12:00:00Z",
          version: V2,
        }),
      ),
    ],
    warnings: [
      {
        subject: `${weight1.item_id}:r2`,
        message: `correction ${weight1.item_id}:r2 of ${WEIGHT} was published while frozen`,
      },
    ],
    checks: ["P3"],
  },
  {
    name: "P3: a correction of a snapshot the schedule does not release on",
    archives: [
      day("2026-12-31", quarterly),
      day(
        "2027-01-01",
        hold(quarterly, "2027-01-01"),
        release(VALUE, "2027-01-01", "1300", { revision: 2, releasedAt: "2027-01-02T12:00:00Z" }),
      ),
    ],
    warnings: [
      {
        subject: release(VALUE, "2027-01-01", "0", { revision: 2 }).item_id,
        message: `correction ${release(VALUE, "2027-01-01", "0", { revision: 2 }).item_id} of ${VALUE} is on 2027-01-01, which its schedule quarter_start does not release on`,
      },
    ],
    checks: ["P3"],
  },
  {
    name: "P4: a point that never decreases released a lower value",
    archives: [
      day("2027-01-01", release(MADE, "2027-01-01", "100")),
      day("2027-01-02", release(MADE, "2027-01-02", "3")),
    ],
    warnings: [
      {
        subject: release(MADE, "2027-01-02", "0").item_id,
        message: `point ${MADE} released 3 on 2027-01-02, below the 100 released before it, but its rule never decreases`,
      },
    ],
    checks: ["P4"],
  },
  {
    name: "P5: a held point changed its value",
    archives: [
      day("2027-01-02", stock2),
      day("2027-01-03", hold(stock2, "2027-01-03", { value: "999" })),
    ],
    warnings: [{ subject: release(STOCK, "2027-01-03", "0").item_id, message: HELD(STOCK) }],
    checks: ["P5"],
  },
  {
    name: "P5: a hold still repeats the replaced value a snapshot later",
    archives: [
      day("2026-12-31", quarterly, correctedQuarter),
      day("2027-01-01", hold(quarterly, "2027-01-01")),
      day("2027-01-02", hold(correctedQuarter, "2027-01-02")),
      day("2027-01-03", hold(quarterly, "2027-01-03")),
    ],
    warnings: [{ subject: release(VALUE, "2027-01-03", "0").item_id, message: HELD(VALUE) }],
    checks: ["P5"],
  },
  {
    name: "P5: a hold ignores a correction, though the methodology of the item it replaced was not read",
    archives: [
      day(
        "2026-12-31",
        {
          ...quarterly,
          evidence: {
            ...quarterly.evidence,
            methodology: "https://feed.example.com/methodology/point-vectors-0.0",
          },
        },
        correctedQuarter,
      ),
      day("2027-01-01", hold(quarterly, "2027-01-01")),
      // It can have been decided before the correction; the next day cannot.
      day("2027-01-02", hold(quarterly, "2027-01-02")),
      day("2027-01-03", hold(quarterly, "2027-01-03")),
    ],
    warnings: [{ subject: release(VALUE, "2027-01-03", "0").item_id, message: HELD(VALUE) }],
    checks: ["P5"],
  },
  {
    name: "P5: a hold repeats a correction that is recorded only after it, and has another value date",
    archives: [
      day("2026-12-31", quarterly, laterLag),
      day("2027-01-01", hold(laterLag, "2027-01-01", { version: V1 })),
    ],
    warnings: [{ subject: hold(laterLag, "2027-01-01").item_id, message: HELD(VALUE) }],
    checks: ["P5"],
  },
  {
    name: "P5: a hold repeats a correction that is recorded only after it, of a release before the last one",
    archives: [
      day("2027-01-01", stock1, correctedLate),
      day("2027-01-02", stock2),
      day("2027-01-03", hold(correctedLate, "2027-01-03")),
    ],
    warnings: [{ subject: hold(correctedLate, "2027-01-03").item_id, message: HELD(STOCK) }],
    checks: ["P5"],
  },
  {
    name: "P5: a hold repeats a release that is recorded only after it",
    archives: [
      day("2026-12-31", stock0),
      {
        date: "2027-01-01",
        snapshots: [
          {
            revision: "1",
            declaration: { record_time: "2027-01-03T00:41:10Z" },
            items: [stock1],
          },
        ],
      },
      day("2027-01-02", hold(stock1, "2027-01-02")),
      day("2027-01-03", hold(stock1, "2027-01-03")),
    ],
    warnings: [{ subject: hold(stock1, "2027-01-02").item_id, message: HELD(STOCK) }],
    checks: ["P5"],
  },
  {
    name: "P5: a hold with the released_at of one possible last release repeats neither, and the other has another value date",
    archives: [
      day(
        "2027-01-01",
        stock1,
        release(STOCK, "2027-01-01", "350", {
          revision: 2,
          releasedAt: "2027-01-03T12:00:00Z",
          version: V2,
        }),
      ),
      day("2027-01-02", hold(stock1, "2027-01-02")),
      day("2027-01-03", hold(stock1, "2027-01-03", { value: "999" })),
    ],
    warnings: [{ subject: release(STOCK, "2027-01-03", "0").item_id, message: HELD(STOCK) }],
    checks: ["P5"],
  },
  {
    name: "P6: a frozen point names a next release",
    snapshot_dates: ["2026-12-31", "2027-01-01"],
    archives: [day("2027-01-01", hold(recalled, "2027-01-01", { next: "2027-01-03" }))],
    warnings: [
      {
        subject: release(RECALLED, "2027-01-01", "0").item_id,
        message: "next_release_not_before is 2027-01-03, but the metric is frozen",
      },
    ],
    checks: ["P6"],
  },
  {
    name: "P6: a point that is not frozen names no next release",
    archives: [day("2027-01-02", release(STOCK, "2027-01-02", "340", { next: null }))],
    warnings: [
      {
        subject: stock2.item_id,
        message: "next_release_not_before is null, but the metric is not frozen",
      },
    ],
    checks: ["P6"],
  },
];

/** The vectors, after checking each against the reference validator. */
export function pointVectors(): unknown {
  for (const v of VERSIONS) {
    const parsed = parseDocument("methodology", v.methodology);
    if (!parsed.ok) throw new Error(`${v.methodology.name}: ${parsed.problems.join("; ")}`);
    const errors = methodologyDocumentErrors(v.methodology);
    if (errors.length > 0) throw new Error(`${v.methodology.name}: ${errors.join("; ")}`);
  }
  const series = cases.map((c) => ({
    ...c,
    snapshot_dates: c.snapshot_dates ?? c.archives.map((a) => a.date),
  }));
  for (const c of series) {
    const got = pointSeriesWarnings({
      archives: new Map(c.archives.map((a) => [a.date, a.snapshots])),
      snapshotDates: c.snapshot_dates,
      methodology: (url) => VERSIONS.find((v) => v.url === url)?.methodology ?? null,
    });
    if (canonicalize(got) !== canonicalize(c.warnings) || c.checks.length !== got.length)
      throw new Error(
        `${c.name}: the validator reports ${canonicalize(got)}, the vector states ${canonicalize(c.warnings)}`,
      );
  }
  return {
    description:
      "Point checks over consecutive snapshots (SPEC 4.1, 4.2 and 8; VERIFY 'Check the release rules', P1 to P6). Every item cites one of `methodologies` by its URL. `series_checks`: the archives a validator read, by date (each snapshot's revision, its declaration's record_time and its items), every snapshot date of the feed (`snapshot_dates`), and the warnings P1 to P6 give, by item id. `checks` names the check of each warning, in the same order. The texts are those of VERIFY; a validator with other texts can compare `checks` instead.",
    feed_id: FEED,
    methodologies: VERSIONS.map((v) => ({
      url: v.url,
      methodology: v.methodology,
      methodology_sha256: methodologyHash(v.methodology),
    })),
    series_checks: series,
  };
}
