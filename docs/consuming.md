# Read a feed

[Docs](README.md) › Read a feed

`followFeed` from `@fairmint/cadf` downloads a feed, verifies every item and remembers what it saw. It runs in
Node.js 22+, browsers and workers.

- Not using JavaScript? [`cadf export`](cli.md#cadf-export) writes verified rows for Python, SQL or a shell.
- Writing a reader in another language? See [Implement CADF](implementing.md).

## Quickstart

```js
// npm install @fairmint/cadf, then: node quickstart.mjs
import { followFeed } from "@fairmint/cadf";

const BASE_URL = "https://feed.example.com";
const FEED_ID = "example-equity";

// Reads discovery, then every item since the feed's start, and verifies each one.
// One sync reads at most 1,000 pages, so a long feed takes a few: repeat until complete.
const feed = followFeed(BASE_URL, { feedId: FEED_ID });
let result = await feed.sync();
while (!result.complete) result = await feed.sync();
// The newest verified value of each metric; an item that failed a check is never here.
// A flow's value is the amount over its period, which a held flow repeats: print the period.
console.table(
  feed.latest().map((i) => ({
    metric: i.metric,
    value: i.value,
    unit: i.unit,
    period: i.period_start && `${i.period_start}/${i.period_end}`,
    as_of: i.as_of,
  })),
);
// An item held back is not shown above: say why, and that the table is not the whole feed.
if (!result.ok) {
  console.error(result.blocked);
  process.exitCode = 1;
}
```

Leave `feedId` out when the publisher serves one feed. No feed at hand? The
[test feed](#testing-your-integration) runs in memory.

## What a sync does

```mermaid
flowchart LR
  discovery["Read discovery<br/>(feeds, keys)"] --> pages["Read new pages"]
  pages --> items["Check each item<br/>signature, proof,<br/>methodology"]
  items --> log["Check the history log<br/>and the archives"]
  log --> ok{"All passed?"}
  ok -->|yes| use["Usable:<br/>latest(), items(),<br/>newlyEffective"]
  ok -->|not yet| held["Held back:<br/>ok is false,<br/>blocked says why"]
```

| Result | Means |
| --- | --- |
| `newlyEffective` | Items that became usable in this sync. Forward these to your database or queue |
| `noLongerEffective` | Ids no longer in effect: a correction replaced them, a withdrawal took them back, or the publisher signed two items under one id |
| `complete` | `false` when there are more pages: sync again |
| `ok` | `false` when something is held back, and `blocked` says why ([what to do](#when-something-is-missing)) |

A sync that cannot read the feed throws `ConsumerError` and changes nothing, so retrying is safe.

<details>
<summary>What else makes a sync throw, and what is safe to do</summary>

- A page or the discovery document cannot be read, or names [another publisher](trust.md#know-whose-feed-it-is), or lists
  [another key under a known key id](consuming-advanced.md#the-keys-a-reader-remembers).
- The publisher serves another major version of the specification. The message names both. A later version of the same major
  is read, and members this reader does not know are ignored.
- Overlapping `sync()` calls on one follower run one after another.
- Discovery is read again on every sync, because a publisher adds a key when it rotates. If you call
  [the parts](consuming-advanced.md#the-parts) yourself, call `discover()` at the start of every sync too.

</details>

## Go on where you stopped

Save the state after each sync and pass it back. The next sync reads only what is new, and checks that the
publisher did not rewrite its history.

<!-- prelude
declare function load(): Promise<import("@fairmint/cadf").FollowState | null>;
declare function save(state: unknown): Promise<void>;
declare function deliver(items: readonly unknown[]): Promise<void>;
-->
```ts
import { followFeed } from "@fairmint/cadf";

const feed = followFeed("https://feed.example.com", { state: await load() });
const { newlyEffective } = await feed.sync();
await deliver(newlyEffective); // first your data,
await save(feed.toJSON()); // then the state: a crash in between repeats items, and never loses one
```

Complete programs: a [scheduled Node.js job](../demo/examples/cadf-consumer.mjs) and a
[browser page](../demo/examples/browser.mjs). The [demo](https://fairmint.github.io/cadf/)'s Code tab fills them in
for any feed. The state grows with the feed: [how to keep it small](consuming-advanced.md#the-size-of-the-state).

## Reading an item

`latest()`, `items()` and `newlyEffective` return verified items with corrections applied. The members you will use
most ([all of them](../spec/SPEC.md#3-items)):

| Field | Meaning |
| --- | --- |
| `asset.id`, `metric` | What is measured |
| `dimensions` | How the metric is broken down (`{}` when it is not) |
| `value` | A decimal **string**, such as `"1600000000"` or `"-12.5"`. Use a decimal library: `parseFloat` loses precision |
| `unit` | The value's unit |
| `as_of` | The instant the snapshot describes |
| `period_start`, `period_end` | A flow only: the amount is over `[period_start, period_end)` |
| `release.value_as_of` | The instant the value describes; for a flow, its `period_end`. It is earlier than `as_of` when the value has a lag or is held |
| `release.next_release_not_before` | When there is a schedule: when to expect the next release, at the earliest. A correction can come sooner |
| `replaces` | On a correction: the item it replaces |
| `withdrawn` | `true` on a withdrawal, which has no `value`: the publisher takes back the value it replaces |

A **withdrawal** is in `newlyEffective`, and every value it took back in `noLongerEffective`, so that a database can drop them. `latest()` and `items()` leave it out, with the
values it took back: they hold only items with a `value`.

A **held** value repeats the last release, with its old `value_as_of`. It means "not released since", never "no
activity" ([SPEC 4.2](../spec/SPEC.md#42-held-values)). A metric can also be missing from a snapshot: that says nothing
about its value, and is never a zero.

A **series** is one metric of one asset with one set of dimensions, in one unit. `seriesOf(items)` groups items by series,
`latestBySeries(items)` keeps the newest of each, and `itemSeriesKey(item)` is a series' identity.

### Points and flows

A **point** is a level, such as holders: never add points up. A **flow** is an amount over a period, such as
shares issued: add flows up, but count each period once.

```text
snapshot      Fri     Sat     Sun     Mon
point         1,000   1,000   1,000   1,040    a level each time: never add
flow          25      25      25      40       an amount over a period
its period    Fri     Fri     Fri     Sat-Mon
                      └─ held ─┘

add by snapshot   25 + 25 + 25 + 40 = 115      wrong: Friday counts three times
add by period     25 + 40           =  65      right
```

`flowPeriods` and `sumFlow` do this for you:

```js
// npm install @fairmint/cadf, then: node flows.mjs
import { flowPeriods, followFeed, seriesOf, sumFlow } from "@fairmint/cadf";

const BASE_URL = "https://feed.example.com";
const FEED_ID = "example-equity";

const feed = followFeed(BASE_URL, { feedId: FEED_ID });
let result = await feed.sync();
while (!result.complete) result = await feed.sync();
// A flow is an amount over its period. A hold repeats a period under a new item_id, so never
// add a flow by as_of: read each distinct period once, at its latest revision (SPEC 9.6).
for (const items of seriesOf(feed.items()).values()) {
  if (items[0].period_start === undefined) continue; // a point: a level, never added up
  const periods = flowPeriods(items); // oldest first
  for (const p of periods) console.log(p.item.metric, `${p.period_start}/${p.period_end}`, p.value);
  // The amount over whole periods, here all of them. sumFlow throws when the range splits a
  // period or covers time no verified period covers: a period not yet released, or one whose
  // only copy did not verify, which leaves a gap.
  const from = periods[0].period_start;
  const to = periods[periods.length - 1].period_end;
  let total;
  try {
    total = sumFlow(items, from, to);
  } catch (e) {
    total = `unavailable: ${e instanceof Error ? e.message : e}`;
  }
  console.log(items[0].metric, `${from}/${to}`, "total", total);
}
// A period whose items are held back is a gap here: say why.
if (!result.ok) {
  console.error(result.blocked);
  process.exitCode = 1;
}
```

<details>
<summary>Ranges, gaps and what sumFlow refuses</summary>

Any range of whole periods works: `sumFlow(items, "2027-01-01T00:00:00Z", "2027-01-08T00:00:00Z")`.

Time that no period covers has no stated amount, which is not zero: the publisher left it out, has not released it yet,
or the only copy did not verify. `sumFlow` throws for a range across it
([SPEC 9.6](../spec/SPEC.md#96-reading-flows)).

</details>

## When something is missing

A sync that finds nothing to show does not throw. Its result says which of these it was:

| `SyncResult` | Meaning | What to do |
| --- | --- | --- |
| `ok` true, `items` empty | The feed published nothing new, or nothing yet | Nothing. A publisher serves a new snapshot in its pages about two minutes after it published it |
| `ok` false | Items arrived and are held back (`pending`), or the archive does not give one the pages left out or altered; `blocked` says why, each reason once | Usually sync again: what is held or missing is checked again on every sync |
| `rejected` above 0 | A copy's own bytes failed a check (`store.rejected()`). It is never used, and `ok` does not count it | Look at `items[].problems`: the publisher, or something between you and it, altered it |
| `conflicted` above 0 | The publisher signed two items under one id, and neither is used | Tell the publisher |
| `seriesProblems` not empty | The publisher signed values that contradict each other, such as another value for the same instant with no correction that names it. Both stay usable, and `ok` does not count it | Show a warning, and ask the publisher which is right |
| `stale` not null | The pages are behind the feed's log, or the host is behind Canton ([Detecting a stale feed](trust.md#detect-a-stale-feed)) | Alert when it stays for more than a few minutes |
| `complete` false | `maxPages`, or about 130,000 items, stopped the poll | Sync again |

<details>
<summary>Find the snapshot that failed</summary>

`feed.problems()` is `blocked` and `stale` of the last sync that finished. A snapshot that fails holds back its own items
and no others, so the rest of the feed goes on. A log that fails holds back everything new.

The details are in `archives`, one entry per `as_of` read:

- `problems`: the document itself. It could not be read (`... answered HTTP 503`), it is of another
  feed or `as_of`, or it lacks a snapshot the log lists. Nothing in it is used.
- `snapshots[].snapshotProblems`: one revision. Its root does not rebuild, an item in it was
  altered, or its proofs do not match the log.
- `snapshots[].problems`: the same, with the problems of its items (`<item_id>: ...`).

While an archive is missing, `ok` stays false and each sync asks for it again. Only the publisher can put it back.

</details>

A feed that stops, or a host that shows an old copy, serves nothing wrong.
[Detect a stale feed](trust.md#detect-a-stale-feed) shows three ways to notice.

## Testing your integration

`@fairmint/cadf/testing` publishes the spec's example feed in memory and serves it, with real
signatures and anchors, so the consumer verifies it as it would a live feed. Its `fetch` answers
in process: pass it to the consumer, and no port or network is used.

```ts
import { followFeed } from "@fairmint/cadf";
import { createTestFeed } from "@fairmint/cadf/testing";

const testFeed = await createTestFeed({ snapshots: 3 });
const feed = followFeed(testFeed.baseUrl, { fetch: testFeed.fetch });
await feed.sync();

// A correction takes the place of the item it corrects.
await testFeed.correct("2027-01-01T00:00:00Z", "example.com/issuers_count", "45");
const { newlyEffective, noLongerEffective } = await feed.sync(); // one item each

// A withdrawal takes the value back and gives none.
await testFeed.withdraw("2027-01-02T00:00:00Z", "example.com/issuers_count");
await feed.sync();

// An altered item is never used.
const [altered] = await testFeed.publish(); // the next snapshot's items
if (altered) testFeed.tamper(altered.item_id); // served altered from now on
const { ok, blocked, items } = await feed.sync(); // ok is false, and blocked says why
const failed = items.filter((i) => !i.ok); // every item of that snapshot
```

<details>
<summary>What the altered item does to the rest of its snapshot, and testing over a real port</summary>

The altered item fails its checks and is stored as rejected (`feed.store.rejected()`). The archive serves it altered too,
so its snapshot fails, and the snapshot's other items stay pending (`feed.store.pending()`). Other snapshots, and
corrections of them, are not affected. `tamper` changes only what is served from then on: tamper an item the next sync reads
for the first time, since a follower never polls an item again that it has read.

For code that fetches by URL and takes no `fetch`, `createTestFeed({ listen: true })` serves the
feed on a local port in Node.js (call `close()` when done). The values are synthetic and the signing
key is public: never trust them outside tests.

</details>

## Write to a file or a database

To get rows without writing code, use [`cadf export`](cli.md#cadf-export). In your own program, a sink takes the items
a sync made usable, and skips the ones it already wrote:

```ts
import { followFeed } from "@fairmint/cadf";
import { jsonlFileSink } from "@fairmint/cadf/sinks";

const feed = followFeed("https://feed.example.com");
const sink = await jsonlFileSink("items.jsonl");
const { newlyEffective } = await feed.sync();
await sink.write(newlyEffective);
```

`csvFileSink` writes the flat columns `ITEM_CSV_COLUMNS`, `jsonlFileSink` one canonical item per line. For another
destination, implement `ItemSink` with `itemCsvRow` or `itemJsonlLine`. A correction is a new row, a withdrawal is one with no value, and the replaced row
stays: [Load a warehouse](data-platform-mapping.md) has the tables and views.

**Next:** [what verification proves](trust.md), and how to confirm a feed on Canton. Reference:
[state, limits and the parts](consuming-advanced.md).
