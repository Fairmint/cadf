# Loading a CADF feed into an analytics warehouse

[Docs](README.md) › [Read a feed](consuming.md) › Load a warehouse

For a data platform, an analyst or a pipeline that wants a feed's numbers as rows: one command writes verified items to a
file, and this page maps them to tables, keys and types.

| You use | Go to |
| --- | --- |
| Python, DuckDB or TypeScript | [Pipeline](#pipeline) |
| PostgreSQL or another warehouse | [Tables](#tables), then [Loading](#loading) |
| Charts and aggregates | [Time](#time), [Points and flows](#points-and-flows), [Numbers](#numbers) |

## Pipeline

```mermaid
flowchart LR
  feed["Feed"] --> export["cadf export<br/>verifies every item"]
  export --> items["cadf-items.csv"]
  export --> retired["cadf-retired.csv"]
  items --> staging["Staging table"] --> item[("cadf_item<br/>append-only")]
  retired --> gone[("cadf_retired")]
  item --> views["Views: effective rows,<br/>points, flow periods, latest"]
  gone --> views
```

Load only what a consumer verified: raw JSON from the feed's pages was checked by nobody. One command
reads the feed, checks every item's signature, anchor, methodology and history log, and keeps a file of
the verified items ([`cadf export`](cli.md#cadf-export); it needs Node.js 22 or later, and no JavaScript of yours):

```sh
npx @fairmint/cadf export https://feed.example.com \
  --state cadf-state.json --out cadf-items.csv --retired cadf-retired.csv
```

Run it about as often as the feed publishes, with the same three files:

| File | Holds |
| --- | --- |
| `cadf-items.csv` | One row per verified item, new ones appended ([`cadf_item`](#cadf_item-one-row-per-item-key-item_id)). With a `.jsonl` name, the item's canonical JSON on one line: for a raw or lake layer, or a semi-structured column |
| `cadf-retired.csv` | The ids of rows no longer in effect ([Corrections](#corrections-and-revisions)), replaced on each run |
| `cadf-state.json` | What the reader must remember: every item received, the signing keys and the recorded log head. Keep it with the files; it is not for loading |

Exit code 0 means that everything read is in the file. 1 means that some items are held back and will come on a later
run: load the file, and alert. 2 and 3 are failures of the call and of the feed's host. Rows never repeat in the
file, and a run after a crash completes it.

### In Python

A decimal in a CSV is read as a float unless you say otherwise, and an empty cell or a name such as
`NA` as a missing value. Read every column as text, then convert:

```python
from decimal import Decimal

import pandas as pd

items = pd.read_csv("cadf-items.csv", dtype=str, keep_default_na=False)
retired = pd.read_csv("cadf-retired.csv", dtype=str)["item_id"]
items = items[~items["item_id"].isin(retired) & (items["value"] != "")]  # leaves the values in effect
items = items.assign(
    value=items["value"].map(Decimal),
    revision=items["revision"].astype(int),
    as_of=pd.to_datetime(items["as_of"], utc=True),
)
holders = items[items["metric"] == "equity-aggregate/holders_count"].set_index("as_of")["value"]
```

For the current values only, without files:

```python
import io
import subprocess

import pandas as pd

command = ["npx", "@fairmint/cadf", "export", "https://feed.example.com", "--latest", "--format", "csv"]
run = subprocess.run(command, stdout=subprocess.PIPE, text=True)
if run.returncode not in (0, 1):  # 1: verified rows, and others held back (stderr says why)
    raise RuntimeError(f"cadf export exited {run.returncode}")
latest = pd.read_csv(io.StringIO(run.stdout), dtype=str, keep_default_na=False)
```

### In DuckDB

```sql
create table cadf_item as
select * replace (value::decimal(38, 6) as value, revision::integer as revision)
from read_csv('cadf-items.csv', all_varchar = true);
create table cadf_retired as select * from read_csv('cadf-retired.csv', all_varchar = true);
```

`decimal(38, 6)` rounds a value with more than six decimals: choose the scale for your metrics. The views below run
on these tables.

### In TypeScript

A service on Node.js can do the same in process. [`followFeed`](consuming.md) returns in
`newlyEffective` the items that became usable in a sync. Hand them to a sink from
`@fairmint/cadf/sinks`, then save the follower's state:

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

| Sink | One row is |
| --- | --- |
| `csvFileSink` | The item's flat columns (`ITEM_CSV_COLUMNS`), RFC 4180, CRLF, header once |
| `jsonlFileSink` | The item's canonical JSON (RFC 8785) on one line |

Both append, wait until the rows are on the disk, and are idempotent on `item_id`: items already in the
file are skipped, also by a new sink after a restart, and a last row a crash left unfinished is dropped
and written again. Another destination is an `ItemSink` (`write(items): Promise<number>`); `itemCsvRow`
and `itemJsonlLine` are the formats, and they run in a browser.

## Tables

Keep the verified items as an append-only fact table, and derive everything else from it.

### `cadf_item`: one row per item, key `item_id`

The CSV columns, with a warehouse type for each. An absent or null member is an empty cell: load it
as `NULL`.

| Column | Type | From |
| --- | --- | --- |
| `item_id` | text, primary key | `item_id`. Opaque: do not parse it, use the columns below |
| `feed_id`, `profile` | text | `feed_id`, `profile` (for example `equity-aggregate/0.1`; `NULL` when the metric is in no profile) |
| `asset_id_scheme`, `asset_id`, `asset_admin`, `asset_class`, `asset_name`, `asset_symbol` | text | `asset` |
| `metric` | text | `metric` (for example `equity-aggregate/holders_count`) |
| `value` | numeric, no float | `value`, a decimal string ([Numbers](#numbers)). `NULL` on a withdrawal: the row takes back the value of the one it `replaces` ([Corrections](#corrections-and-revisions)) |
| `unit` | text | `unit` |
| `as_of` | timestamptz | `as_of`, the snapshot instant |
| `revision` | integer | 1 as first published, 2 and up for a correction |
| `period_start`, `period_end` | timestamptz | Flows only, `NULL` on a point: the period `[period_start, period_end)`, start included, end excluded ([Points and flows](#points-and-flows)) |
| `dimensions` | jsonb, or the canonical JSON text | `dimensions`, canonical JSON (`{}` for none); part of the series key, so use a type that compares |
| `value_as_of`, `released_at`, `next_release_not_before` | timestamptz | `release` |
| `privacy_aggregation`, `privacy_suppression` | text | `privacy`, when the publisher states it; the rules applied are in `privacy_suppression` |
| `methodology`, `methodology_sha256` | text | `evidence`: the methodology the item follows, by URL and hash |
| `anchor_record_time`, `anchor_contract_id`, `anchor_merkle_root` | timestamptz, text, text | `evidence.anchor`: where the snapshot is anchored on Canton |
| `source_provider`, `source_license` | text | `source`, when the publisher is not the origin |
| `replaces` | text | The `item_id` a correction replaces |
| `signature_key_id` | text | `signature.key_id` |
| `meta` | jsonb, or text | `meta`, the publisher's own members, canonical JSON |

In PostgreSQL, in the order of the CSV:

<!-- sql: schema -->
```sql
create table cadf_item (
  item_id text primary key,
  feed_id text not null,
  profile text,
  asset_id_scheme text not null,
  asset_id text not null,
  asset_admin text,
  asset_class text,
  asset_name text,
  asset_symbol text,
  metric text not null,
  value numeric, -- null on a withdrawal
  unit text not null,
  as_of timestamptz not null,
  revision integer not null,
  period_start timestamptz,
  period_end timestamptz,
  dimensions jsonb not null,
  value_as_of timestamptz not null,
  released_at timestamptz not null,
  next_release_not_before timestamptz,
  privacy_aggregation text,
  privacy_suppression text,
  methodology text not null,
  methodology_sha256 text not null,
  anchor_record_time timestamptz,
  anchor_contract_id text,
  anchor_merkle_root text,
  source_provider text,
  source_license text,
  replaces text,
  signature_key_id text,
  meta jsonb
);

-- The rows of cadf_item that are no longer in effect: cadf-retired.csv.
create table cadf_retired (
  item_id text primary key
);
```

The views on this page use only standard SQL, so they run as they are on other engines with window functions
too. SQLite has no exact decimal type: declare `value` as `text` there. Name the types of your own
engine otherwise.

The columns hold what a chart, a filter and a lineage link need. The JSONL line holds the whole
item, including the signature and the inclusion path: keep it as a raw column if the platform will
re-verify or show the evidence itself.

### `cadf_effective`: the rows in effect

A corrected or withdrawn row stays in the table, so read values through these views, which leave it out
([Corrections](#corrections-and-revisions)). The other SQL on this page reads them, so create them first:

<!-- sql: cadf_effective -->
```sql
create view cadf_effective as
select * from (
  select i.*, row_number() over (
    partition by feed_id, asset_id_scheme, asset_id, asset_admin, metric, dimensions, unit, as_of
    order by revision desc
  ) as revision_rank
  from (
    -- When the release was last withdrawn, if it was: also before a value was given again.
    select c.*, max(case when value is null then released_at end) over (
      partition by feed_id, asset_id_scheme, asset_id, asset_admin, metric, dimensions, unit, value_as_of
    ) as withdrawn_at
    from cadf_item c
  ) i
  where not exists (select 1 from cadf_retired r where r.item_id = i.item_id)
) ranked where revision_rank = 1 and (withdrawn_at is null or released_at > withdrawn_at);

-- Points: a level per snapshot. Flows are in cadf_flow_period.
create view cadf_metric_value as
select * from cadf_effective where period_start is null;
```

### Other tables

| Table | Key | Source | Notes |
| --- | --- | --- | --- |
| `cadf_feed` | `feed_id` | Discovery (`feeds`) and each feed page (`publisher`, `network`, `spec_version`) | One row per feed followed. `network` (`mainnet`, `devnet`, ...) belongs here, not on every item, and a platform must not mix networks in one series |
| `cadf_series` | the series key | Derived from `cadf_item` | One row per asset, metric, dimensions and unit; hold the display name and any platform entity id here |
| `cadf_retired` | `item_id` | `cadf export --retired` | The rows no longer in effect; replace it on each load |
| `cadf_metric_value` | series key, `as_of` | A view over `cadf_effective` | Points: the effective value per snapshot ([its definition](#cadf_effective-the-rows-in-effect)) |
| `cadf_flow_period` | series key, `period_start` | A view over `cadf_effective` | Flows: one amount per distinct period, that of its item with the latest `released_at` ([Points and flows](#points-and-flows)) |
| `cadf_snapshot` (optional) | `feed_id`, `as_of`, `revision` | The archive document (`archive_url_template`) | Only to show a snapshot's declaration (`contract_id`, `update_id`, `record_time`, `merkle_root`, `tree_size`, `supersedes`) beyond what the items' anchor columns carry. The consumer has already checked it |

A **series key** is the asset (`asset_id_scheme`, `asset_id` and `asset_admin`: an id is only unique
within its scheme and admin), `metric`, `dimensions` and `unit`: what `itemSeriesKey` returns. It does not include
`feed_id`, so the same asset and metric from two feeds is one series: add `feed_id` when the platform
treats feeds as separate sources.

## Time

Three clocks are on every item, and they answer different questions:

| Column | Meaning | Use |
| --- | --- | --- |
| `as_of` | The instant the snapshot is of: it holds what happened before it. The snapshot of all of December is `2027-01-01T00:00:00Z` | The series' time axis, one row per snapshot |
| `value_as_of` | The instant the value is of. Equal to `as_of`, or earlier with a lag or when the value is held. For a flow, the end of its period | When the number was measured |
| `released_at` | When the publisher released the value; for a held value, the original release | What was known, and when |
| `anchor_record_time` | When the snapshot was recorded on Canton; later than `released_at` | Evidence, not analysis |

For a point, plot the series on `as_of` for one point per snapshot, or on `value_as_of` to show only what was
actually released. For point-in-time analysis ("what did the feed say on 15 January"), use
`value_as_of` as the valid time and `released_at` as the time the value became known, and keep
corrections as later rows rather than overwriting.

A held point **repeats** the last release unchanged in a snapshot that releases nothing newer, with an older
`value_as_of` ([SPEC 4.2](../spec/SPEC.md#42-held-values)); a held flow repeats its period
([Points and flows](#points-and-flows)). It means "not released since", never "no
activity" or zero. A release advances `value_as_of` even when the value is unchanged, so
`value_as_of` is the release marker, not the value. To get only the changes, keep the first row for
each `value_as_of`:

<!-- sql: releases -->
```sql
select * from (
  select v.*, row_number() over (
    partition by feed_id, asset_id_scheme, asset_id, asset_admin, metric, dimensions, unit, value_as_of
    order by as_of
  ) as snapshot_of_release
  from cadf_metric_value v
) ranked where snapshot_of_release = 1;
```

`next_release_not_before` is the earliest instant the next scheduled release can appear (`NULL` for a metric
with no schedule, or a frozen one). A correction or a new schedule can change the value sooner. Use it to decide that a flat series is on schedule, not to flag it stale.

## Points and flows

Every metric is a **point** or a **flow** ([SPEC 3.3](../spec/SPEC.md#33-points-and-flows)). The
methodology entry states which (`kind`); in the table, a flow's items have `period_start` and
`period_end` and a point's do not.

- A **point** is a level at one instant (`value_as_of`), such as the number of holders. Never
  add points: the sum of two snapshots' holders measures nothing.
- A **flow** is an amount over its period `[period_start, period_end)`, such as the shares issued
  during it. Both ends are UTC instants: store them as `timestamptz` and compare them as instants.
  Flows are additive over distinct periods.

A flow is identified by its series and its period, never by `item_id` or `as_of`
([SPEC 9.6](../spec/SPEC.md#96-reading-flows)). A snapshot that releases no newer period
repeats the last period unchanged under a new `item_id` (a hold), and a correction publishes a new
revision of the period. Keep one row per period: the item with the latest `released_at`. A hold
repeats the `released_at` of the revision it repeats and a correction is released later, so that
row holds the latest revision, even when the platform holds only a hold of it. Holds add nothing.

<!-- sql: cadf_flow_period -->
```sql
create view cadf_flow_period as
select * from (
  select e.*, row_number() over (
    partition by feed_id, asset_id_scheme, asset_id, asset_admin, metric, dimensions, unit, period_start, period_end
    order by released_at desc, revision desc, as_of
  ) as period_rank
  from cadf_effective e
  where period_start is not null
) ranked where period_rank = 1;
```

Then sum `value` over the periods in a range. **Never sum a flow by `as_of`**: that adds a held
period once per snapshot. A range that starts or ends inside a period cannot be read (periods are never
split), and time before the first `period_start` or after the last `period_end` is no data, not
zero. The periods of a series never overlap; a gap is time the feed says nothing about. The
consumer's `flowPeriods(items)` and `sumFlow(items, from, to)` apply the same rule in code, and
`sumFlow` refuses a misaligned range or one that covers time no period covers.

For a chart, draw one bar per period, as wide as the time it covers.

## Numbers

`value` is a decimal string with no exponent, no plus sign and no float rounding: an amount or a
share count can exceed what a double holds. Load it as `NUMERIC` (or a string, cast on read), never
`DOUBLE` or `FLOAT`. `unit` says what the number is (`count`, `shares`, `usd`), so keep it beside the
value and do not convert between units here. Do not store `value` as an integer because most
values look whole: a metric may carry decimals.

A published value is often **rounded down on purpose**. `privacy_suppression` lists the rules the
publisher applied, and `round_down-S` means the value is a multiple of `S`
([SPEC 4.3](../spec/SPEC.md#43-release-rules)). For example, an
`equity-aggregate/holders_count` of `12000`, with `round_down-1000`, is a count rounded down to
a multiple of 1,000. Do not present it as an exact count,
do not round it again, and do not interpolate between releases: the snapshots between are held repeats.
`never_decrease` and `large_change_holdout` mean the series is smoothed by rule, so a flat or rising
line is not evidence of no change underneath. Parse `S` into a `precision` column if charts or
tooltips should show it, and show the rule text with the methodology link.

## Dimensions

`dimensions` is a string-to-string object, `{}` for none. Store it as JSON in `cadf_item`, and
pivot it only for the metrics that have a known dimension: in the `equity-aggregate` profile, only
`equity-aggregate/shares_outstanding` has one, `class_type` (`common`, `preferred`, `all`). `all` is the
total: never add `all` to `common` and `preferred`. The dimension is part of the series key, so
rows with different dimensions are different series.

## Corrections and revisions

Items are never changed. A correction is a new item with the same `as_of` and metric, a higher
`revision` and `replaces` naming the item it corrects ([SPEC 8](../spec/SPEC.md#8-corrections)). The
effective value of a series in a snapshot is its highest `revision`, the one that
[`cadf_effective`](#cadf_effective-the-rows-in-effect) keeps.

Rank by `revision`, not by following `replaces`: a consumer that was away while two corrections were
published loads only the last one, whose `replaces` names a revision that is not in the table. A
correction changes history, so reload dependent aggregates, and keep the replaced rows: they are the
audit trail of what the platform showed before. The files are only appended to, and a correction
arrives as a new row, so nothing needs deleting.

**A withdrawal** is a correction with no `value`: the publisher takes the value back and gives none. It takes back every
row of the series with its `value_as_of` that was released no later, so also the later snapshots that repeat the value. The views
leave these rows and the withdrawal out, and a flow has a gap there.

One case removes a row from use without a new row: the publisher signed an item's id again with
different content, and neither copy is effective again. A file cannot take out a row it already
holds, so the id is in `cadf-retired.csv`, with those of the corrected and withdrawn rows, and the view leaves
it out. Without that table the views still apply corrections and the withdrawals in the table, but such a value would stay. In
TypeScript, persist `noLongerEffective` from each sync: it lists all of these, but for
[one case in a compacted state](consuming-advanced.md#making-the-state-smaller). Or compare `feed.store.verified()` with
`feed.items()`.

The newest value of each series, as `cadf export --latest` prints it:

<!-- sql: cadf_latest -->
```sql
create view cadf_latest as
select * from (
  select e.*, row_number() over (
    partition by feed_id, asset_id_scheme, asset_id, asset_admin, metric, dimensions, unit
    -- The newest release, at its latest correction, from the newest snapshot that carries it.
    order by value_as_of desc, released_at desc, as_of desc
  ) as age_rank
  from cadf_effective e
) ranked where age_rank = 1;
```

## Loading

Load the CSV into a staging table, then merge on `item_id` so a reload changes nothing. In
PostgreSQL, whose `COPY` reads RFC 4180 with CRLF and quoted line breaks, from `psql`:

```sql
begin;
create temp table staging (like cadf_item including defaults) on commit drop;
\copy staging from 'cadf-items.csv' with (format csv, header true)
insert into cadf_item select * from staging on conflict (item_id) do nothing;
truncate cadf_retired;
\copy cadf_retired from 'cadf-retired.csv' with (format csv, header true)
commit;
```

The merge reads the whole file each time and skips the rows it has. When the file gets too long for
that, print only the new rows (`--state` without `--out`) into a file per run. Load it with the same merge
when the run exited 0 or 1. After any other code the file may end in half a row: delete it and run again.
Rows that were printed before can come again then, and the merge skips them.

The CSV columns are a stable order and a file is refused when its header differs, so a new release
that adds a column starts a new file; a warehouse that loads JSONL can read the new member without
changing the table. Set the platform's own freshness alert from `next_release_not_before` and the last
run that exited 0, not from the value.

## Choices that belong to your platform

The feed does not decide these; a platform integration does:

- The warehouse dialect, the schema and table names, and the column types for timestamps.
- Which feeds and metrics to expose, their display names, descriptions and units of presentation
  (the metric key and `unit` are the stable identity).
- The mapping from `asset_id` (a registry-scoped or standard id,
  [SPEC 3.4](../spec/SPEC.md#34-asset-ids)) to the platform's own entity
  identifier, and which `asset_class` values become which product categories.
- Whether a chart of a point shows every snapshot (`as_of`) or only releases (`value_as_of`), and how it
  labels a held value and a rounded value.
- Whether corrected values replace earlier ones in published data or are shown as revisions, and the
  retention of replaced rows.
- Freshness SLAs and alerting for a late or failing sync, the schedule of the job, and the backfill
  of a feed's history on first load (`followFeed` reads from the first item).
- Whether the platform re-verifies items from the stored JSONL, or only links to the feed and the
  Canton anchor as the evidence.
- Licensing and attribution of `source_license` data and of the publisher's own terms.
