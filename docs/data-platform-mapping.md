# Loading a CADF feed into an analytics warehouse

This page is informative. It maps what a CADF feed publishes onto the tables, keys and types of a
typical analytics warehouse, for a data platform that republishes or charts the feed's metrics (a
provider such as Blockworks). It describes the mapping generically: where the platform's own naming,
entity ids or SLAs decide, [the last section](#choices-that-belong-to-your-platform) says so. The
rules are in [`spec/SPEC.md`](../spec/SPEC.md); where this page and the specification differ, the
specification wins.

## Pipeline

```text
publisher ──> followFeed (verify) ──> newlyEffective ──> CSV / JSONL sink ──> staging ──> warehouse
```

Load only what the consumer verified. `followFeed` ([consuming](consuming.md)) checks every item's
signature, anchor, methodology and history log, and `newlyEffective` is the items that
became usable in a sync. Hand them to a sink from `@fairmint/cadf/sinks`, then save the follower's
state:

```js
import { followFeed } from "@fairmint/cadf";
import { csvFileSink, jsonlFileSink } from "@fairmint/cadf/sinks";

const feed = followFeed(BASE_URL, { feedId: FEED_ID, state });
const csv = await csvFileSink("cadf-items.csv");
const jsonl = await jsonlFileSink("cadf-items.jsonl");
let sync;
do {
  sync = await feed.sync(); // one sync reads a bounded number of pages: repeat until complete
  await csv.write(sync.newlyEffective);
  await jsonl.write(sync.newlyEffective);
} while (!sync.complete);
save(feed.toJSON()); // after the sinks: a crash in between only repeats items, which a sink skips
if (!sync.ok) console.error(sync.blocked); // items held back, and why: they load on a later run
```

| Sink | One row is | Use it for |
| --- | --- | --- |
| `csvFileSink` | The item's flat columns (`ITEM_CSV_COLUMNS`), RFC 4180, CRLF, header once | `COPY` or a bulk load into a relational table |
| `jsonlFileSink` | The item's canonical JSON (RFC 8785) on one line | A raw or lake layer, a semi-structured column, replaying into another system |

Both append and are idempotent on `item_id`: items already in the file are skipped, also by a new
sink after a restart, and a last row a crash left unfinished is dropped and written again. Another
destination is an `ItemSink` (`write(items): Promise<number>`); `itemCsvRow` and `itemJsonlLine`
are the formats, and they run in a browser.

## Tables

Keep the verified items as an append-only fact table, and derive everything else from it.

### `cadf_item`: one row per item, key `item_id`

The CSV columns, with a warehouse type for each. An absent or null member is an empty cell: load it
as `NULL`.

| Column | Type | From |
| --- | --- | --- |
| `item_id` | text, primary key | `item_id`. Opaque: do not parse it, use the columns below |
| `feed_id`, `profile` | text | `feed_id`, `profile` (for example `equity/0.1`) |
| `asset_id_scheme`, `asset_id`, `asset_class`, `asset_name`, `asset_symbol` | text | `asset` |
| `metric` | text | `metric` (for example `equity/holders_count`) |
| `value` | numeric, no float | `value`, a decimal string ([Numbers](#numbers)) |
| `unit` | text | `unit` |
| `as_of` | timestamptz | `as_of`, the snapshot instant |
| `revision` | integer | 1 as first published, 2 and up for a correction |
| `period_start`, `period_end` | timestamptz | Flows only, `NULL` on a point: the period `[period_start, period_end)`, start included, end excluded, both at UTC midnight ([Points and flows](#points-and-flows)) |
| `dimensions` | jsonb, or the canonical JSON text | `dimensions`, canonical JSON (`{}` for none); part of the series key, so use a type that compares |
| `trust` | text | `declared`, `recomputed` or `proven` |
| `release_schedule`, `value_as_of`, `released_at`, `next_release_not_before` | text, date, timestamptz, date | `release` |
| `privacy_visibility`, `privacy_aggregation`, `privacy_suppression` | text | `privacy`; the rule applied is in `privacy_suppression` |
| `methodology`, `methodology_sha256` | text | `evidence`: the methodology the item follows, by URL and hash |
| `anchor_record_time`, `anchor_contract_id`, `anchor_merkle_root` | timestamptz, text, text | `evidence.anchor`: where the snapshot is anchored on Canton |
| `source_provider`, `source_license` | text | `source`, when the publisher is not the origin |
| `replaces` | text | The `item_id` a correction replaces |
| `signature_key_id` | text | `signature.key_id` |

The columns hold what a chart, a filter and a lineage link need. The JSONL line holds the whole
item, including the signature and the inclusion path: keep it as a raw column if the platform will
re-verify or show the evidence itself.

### Other tables

| Table | Key | Source | Notes |
| --- | --- | --- | --- |
| `cadf_feed` | `feed_id` | Discovery (`feeds`) and each feed page (`publisher`, `network`, `spec_version`) | One row per feed followed. `network` (`mainnet`, `devnet`, ...) belongs here, not on every item, and a platform must not mix networks in one series |
| `cadf_series` | the series key | Derived from `cadf_item` | One row per asset, metric, dimensions and unit; hold the display name and any platform entity id here |
| `cadf_metric_value` | series key, `as_of` date | A view over `cadf_item` | Points: the effective value per day ([Corrections](#corrections-and-revisions)) |
| `cadf_flow_period` | series key, `period_start` | A view over `cadf_item` | Flows: one amount per distinct period, that of its item with the latest `released_at` ([Points and flows](#points-and-flows)) |
| `cadf_snapshot` (optional) | `feed_id`, date, `revision` | The archive document (`archive_url_template`) | Only to show a snapshot's declaration (`contract_id`, `update_id`, `record_time`, `merkle_root`, `tree_size`, `supersedes`) beyond what the items' anchor columns carry. The consumer has already checked it |

A **series key** is the asset (`asset_id_scheme` and `asset_id`, an id is only unique within its
scheme), `metric`, `dimensions` and `unit`: what `itemSeriesKey` returns. It does not include
`feed_id`, so the same asset and metric from two feeds is one series: add `feed_id` when the platform
treats feeds as separate sources.

## Time

Three clocks are on every item, and they answer different questions:

| Column | Meaning | Use |
| --- | --- | --- |
| `as_of` | The instant the snapshot describes. A daily snapshot for day D is `D T23:59:59Z`: the state at the end of D | The series' time axis, one row per day |
| `value_as_of` | The date whose data the value was taken from. Equal to the snapshot date, or earlier with a lag or when the value is held. For a flow, the last day of its period | When the number was measured |
| `released_at` | When the publisher released the value; for a held value, the original release | What was known, and when |
| `anchor_record_time` | When the snapshot was recorded on Canton; later than `released_at` | Evidence, not analysis |

For a point, plot the series on `as_of` for one point per day, or on `value_as_of` to show only the dates the
value was actually released. For point-in-time analysis ("what did the feed say on 15 January"), use
`value_as_of` as the valid time and `released_at` as the time the value became known, and keep
corrections as later rows rather than overwriting.

A held point **repeats** the last release unchanged on days the rule does not release, with an older
`value_as_of` ([SPEC 4.2](../spec/SPEC.md#42-held-values)); a held flow repeats its period
([Points and flows](#points-and-flows)). It means "not released since", never "no
activity" or zero. A release day advances `value_as_of` even when the value is unchanged, so
`value_as_of` is the release marker, not the value. To get only the changes, keep the first row for
each `value_as_of`:

```sql
select distinct on (feed_id, asset_id_scheme, asset_id, metric, dimensions, unit, value_as_of) *
from cadf_effective
order by feed_id, asset_id_scheme, asset_id, metric, dimensions, unit, value_as_of, as_of;
```

`next_release_not_before` is the earliest date the value can change (`NULL` for a frozen metric).
Use it to decide that a flat series is on schedule, not to flag it stale.

## Points and flows

Every metric is a **point** or a **flow** ([SPEC 3.3](../spec/SPEC.md#33-points-and-flows)). The
methodology entry states which (`kind`); in the table, a flow's items have `period_start` and
`period_end` and a point's do not.

- A **point** is a level at the snapshot's cutoff, such as the holders at the end of the day. Never
  add points: the sum of two days' holders measures nothing.
- A **flow** is an amount over its period `[period_start, period_end)`, such as the shares issued
  during it. Both ends are UTC midnight, so store them as `timestamptz` and compare them as instants.
  Flows are additive over distinct periods.

A flow is identified by its series and its period, never by `item_id` or `as_of`
([SPEC 9.6](../spec/SPEC.md#96-reading-flows)). On a day its rule does not release, the snapshot
repeats the last period unchanged under a new `item_id` (a hold), and a correction publishes a new
revision of the period. Keep one row per period: the item with the latest `released_at`. A hold
repeats the `released_at` of the revision it repeats and a correction is released later, so that
row holds the latest revision, even when the platform holds only a hold of it. Holds add nothing.

```sql
create view cadf_flow_period as
select * from (
  select i.*, row_number() over (
    partition by feed_id, asset_id_scheme, asset_id, metric, dimensions, unit, period_start, period_end
    order by released_at desc, revision desc, as_of
  ) as rn
  from cadf_item i
  where period_start is not null
) ranked where rn = 1;
```

Then sum `value` over the periods in a range. **Never sum a flow by `as_of`**: that adds a held
period once per day. A range that starts or ends inside a period cannot be read (periods are never
split), and time before the first `period_start` or after the last `period_end` is no data, not
zero. In a valid feed the periods of a series are contiguous; a gap means not yet released. The
consumer's `flowPeriods(items)` and `sumFlow(items, from, to)` apply the same rule in code, and
`sumFlow` refuses a misaligned range or one that covers time no period covers.

For a chart, draw one bar per period, as wide as the days it covers: a flow held for three days and
then released covers those days in one period, and its bar spans them.

## Numbers

`value` is a decimal string with no exponent, no plus sign and no float rounding: an amount or a
share count can exceed what a double holds. Load it as `NUMERIC` (or a string, cast on read), never
`DOUBLE` or `FLOAT`. `unit` says what the number is (`count`, `shares`, `usd`), so keep it beside the
value and do not convert between units here. Do not store `value` as an integer because most
values look whole: a metric may carry decimals.

A published value is often **rounded down on purpose**. `privacy_suppression` lists the rules the
publisher applied, and `round_down-S` means the value is a multiple of `S`
([SPEC 4.3](../spec/SPEC.md#43-rule-names-in-privacysuppression)). The equity feed's
`equity/holders_count` of `12000`, with `quarter_start; round_down-1000`, is a count rounded down to
a multiple of 1,000 and released once a quarter. Do not present it as an exact count,
do not round it again, and do not interpolate between quarters: the days between are held repeats.
`never_decrease` and `large_change_holdout` mean the series is smoothed by rule, so a flat or rising
line is not evidence of no change underneath. Parse `S` into a `precision` column if charts or
tooltips should show it, and show the rule text with the methodology link.

## Dimensions

`dimensions` is a string-to-string object, `{}` for none. Store it as JSON in `cadf_item`, and
pivot it only for the metrics that have a known dimension: in the equity profile, only
`equity/shares_outstanding` has one, `class_type` (`common`, `preferred`, `all`). `all` is the
total: never add `all` to `common` and `preferred`. The dimension is part of the series key, so
rows with different dimensions are different series.

## Corrections and revisions

Items are never changed. A correction is a new item with the same `as_of` and metric, a higher
`revision` and `replaces` naming the item it corrects ([SPEC 8](../spec/SPEC.md#8-corrections)). The
effective value of a series on a day is its highest `revision`:

```sql
create view cadf_effective as
select * from (
  select i.*, row_number() over (
    partition by feed_id, asset_id_scheme, asset_id, metric, dimensions, unit, (as_of at time zone 'utc')::date
    order by revision desc
  ) as rn
  from cadf_item i
) ranked where rn = 1;
```

Rank by `revision`, not by following `replaces`: a consumer that was away while two corrections were
published loads only the last one, whose `replaces` names a revision that is not in the table. A
correction changes history, so reload dependent aggregates, and keep the replaced rows: they are the
audit trail of what the platform showed before. The sinks only append, and the consumer delivers a
correction as a new item, so nothing needs deleting.

Two cases remove a row from use without a replacement: a verified item whose id the publisher later
signed with different content is a conflict (`SyncResult.newlyConflicted`, `noLongerEffective`),
and neither copy is effective again. A sink cannot withdraw a row it already wrote, so a platform
that needs to retract it persists `noLongerEffective` from each sync (a `cadf_retired` table of
`item_id`) and excludes those ids in the view.

## Loading

Load the CSV into a staging table, then merge on `item_id` so a reload changes nothing. In
PostgreSQL, whose `COPY` reads RFC 4180 with CRLF and quoted line breaks:

```sql
create temp table staging (like cadf_item including defaults);
\copy staging from 'cadf-items.csv' with (format csv, header true)
insert into cadf_item select * from staging on conflict (item_id) do nothing;
```

The CSV columns are a stable order and a file is refused when its header differs, so a new release
that adds a column starts a new file; a warehouse that loads JSONL can read the new member without
changing the table. A run that fails after the sinks and before the state is saved loads the same
items again: the sink skips them, and the merge would anyway. Run the job once per publication
period of the feed (a daily feed daily), and set the platform's own freshness alert from
`next_release_not_before` and the last successful sync, not from the value.

## Choices that belong to your platform

The feed does not decide these; a platform integration does:

- The warehouse dialect, the schema and table names, and the column types for dates and timestamps.
- Which feeds and metrics to expose, their display names, descriptions and units of presentation
  (the metric key and `unit` are the stable identity).
- The mapping from `asset_id` (a registry-scoped or standard id) to the platform's own entity
  identifier, and which `asset_class` values become which product categories.
- Whether a chart of a point shows every day (`as_of`) or only releases (`value_as_of`), and how it
  labels a held value and a rounded value.
- Whether corrected values replace earlier ones in published data or are shown as revisions, and the
  retention of replaced rows.
- Freshness SLAs and alerting for a late or failing sync, the schedule of the job, and the backfill
  of a feed's history on first load (`followFeed` reads from the first item).
- Whether the platform re-verifies items from the stored JSONL, or only links to the feed and the
  Canton anchor as the evidence.
- Licensing and attribution of `source_license` data and of the publisher's own terms.
