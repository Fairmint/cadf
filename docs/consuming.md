# Consuming a CADF feed

This page is informative. It shows how a reader follows a CADF feed and checks what it receives
with `@fairmint/cadf` (the consumer; also at `@fairmint/cadf/consumer`), which runs in a browser, a
worker or Node.js 22+. The rules are in [`spec/SPEC.md`](../spec/SPEC.md) and
[`spec/VERIFY.md`](../spec/VERIFY.md); where this page and the specification differ, the
specification wins. New to CADF? Read [CADF in one page](concepts.md) first.

## Quickstart

`followFeed` is the whole consumer: each `sync()` reads discovery, polls the feed from where the
last sync stopped, verifies every new item and adds it to a store; `latest()` is the newest verified
value of each series, and `toJSON()` is the one state to save.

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

`feedId` may be left out when the publisher serves one feed. To poll again later from where the
last sync stopped, save `feed.toJSON()` and pass it back as `followFeed(url, { state })`. `sync()`
returns `newlyEffective`, the items that became usable in this sync: forward those to a database or
a queue. [`demo/examples/cadf-consumer.mjs`](../demo/examples/cadf-consumer.mjs) does both from a
daily cron job, and [`demo/examples/browser.mjs`](../demo/examples/browser.mjs) keeps the state in
`localStorage`; the [demo site](https://fairmint.github.io/cadf/)'s Code tab shows them filled in for any feed.

A sync that cannot read discovery or a page throws `ConsumerError` and changes nothing, so retrying
is safe. So does one whose discovery document names [another publisher](#what-verification-proves) or lists
[another key under a known key id](#the-keys-a-reader-remembers). Anything else that goes wrong is in its result: `complete` says only that the feed's pages
were read to the end, and `ok` says that nothing is held back
([Nothing came back](#nothing-came-back)). A publisher on another spec version is refused at discovery with a message that names
both versions (`serves spec_version 0.2; this consumer reads 0.3`). Overlapping `sync()` calls run one after another.

Discovery is read again on every sync, which costs one request: a publisher adds a key when it
rotates, and items signed with the new key fail against a discovery document read before. If you
call the parts below yourself, call `discover()` at the start of every sync too.

## Starting from a CNS name

A publisher may write its discovery URL to its CNS entry ([SPEC 9.1](../spec/SPEC.md#91-discovery)).
`discoverByCns` reads the entry from a Scan API you trust (over https; plain http only for a
loopback host), runs `discover` on the entry's `url` and throws unless the document's publisher is
the entry's owner, so the host is bound to the party. Pass the result's `url` and `cns` to
`followFeed`: each sync reads discovery again and throws, before reading any page, unless its
publisher is still the entry's owner.

```js
import { discoverByCns, followFeed } from "@fairmint/cadf";

const found = await discoverByCns("fairmint.unverified.cns", "https://scan.sv-1.example.net");
const feed = followFeed(found.url, { feedId: "example-equity", cns: found.cns });
```

If you call `syncFeed` yourself, pass the `discoverByCns` result as its `discovery` at each sync,
never a document read by a separate `discover` call.

`cadf validate --cns <name> --scan-url <url>` does the same before its usual checks. The signing keys
still come from the host: the binding says the host speaks for the party, not that the party
signed what it serves (the ledger check does).

## Nothing came back

A sync that finds nothing to show does not throw. Its result says which of these it was:

| `SyncResult` | Meaning | What to do |
| --- | --- | --- |
| `ok` true, `items` empty | The feed published nothing new, or nothing yet | Nothing. A publisher serves a new snapshot in its pages about two minutes after it published it |
| `ok` false | Items arrived and are held back (`pending`), or the archive does not give one the pages left out or altered; `blocked` says why, each reason once | Usually sync again: what is held or missing is checked again on every sync |
| `rejected` above 0 | A copy's own bytes failed a check (`store.rejected()`). It is never used, and `ok` does not count it | Look at `items[].problems`: the publisher, or something between you and it, altered it |
| `conflicted` above 0 | The publisher signed two items under one id, and neither is used | Tell the publisher |
| `stale` not null | The pages are behind the feed's log, or the host is behind Canton ([Detecting a stale feed](#detecting-a-stale-feed)) | Alert when it stays for more than a few minutes |
| `complete` false | `maxPages` stopped the poll | Sync again |

`feed.problems()` is `blocked` and `stale` of the last sync that finished. One bad snapshot holds
back more than its own items: a head is recorded only when every archive read through it passed
([what verification proves](#what-verification-proves)), so the reason is the snapshot that failed,
not the item you miss. A long first read is checked 24 dates at a time, oldest first: the dates
before the batch that fails are in use, and the rest wait.

`blocked` names an archive date or a snapshot. The details are in `archives`, one entry per date
read:

- `problems`: the document itself. It could not be read (`... answered HTTP 503`), it is of another
  feed or date, or it lacks a snapshot the log lists. Nothing of the date is used.
- `snapshots[].snapshotProblems`: one revision. Its root does not rebuild, an item in it was
  altered, or its proofs do not match the log.
- `snapshots[].problems`: the same, with the problems of its items (`<item_id>: ...`).

An archive date the publisher lost for good holds back every reader that has not passed it. Only
the publisher can put it back.

## Detecting a stale feed

A host that stops, or that shows you an old copy, serves nothing wrong: every item still verifies.
Three checks catch it, from the weakest:

**The age of the newest item.** It needs nothing but your own expectation of the feed, for example
that a daily feed is never more than two days old:

<!-- prelude
import type { FollowedFeed } from "@fairmint/cadf";
declare const feed: FollowedFeed;
declare function alertSomeone(message: string): void;
-->
```ts
const HOUR = 3_600_000;
const newest = Math.max(...feed.latest().map((i) => Date.parse(i.as_of)));
// With no item at all, `newest` is -Infinity: that alerts too.
if (Date.now() - newest > 48 * HOUR) alertSomeone("the feed has no new snapshot");
```

Use `as_of`, not `release.value_as_of`: a held value keeps its old date while the feed is alive.

**What the pages leave out.** The log lists every snapshot, so a sync compares the snapshots it
received with the log. It takes a missing one from the archive, applies it, and lists it in
`recovered`; `unserved` holds the ids among them that the pages should have served, because they did
serve a newer snapshot. An honest host leaves none out, so alert on a non-empty `unserved`. (The first
sync after an upgrade may list items an earlier version of this library dropped from its store on a
long first read, and a publisher that ran 0.14 may have published a day before a correction it had
already anchored.) What the archive cannot give yet is not forgotten: an item whose methodology cannot
be read is held pending and listed in `unserved`, and one whose archive cannot be read, or holds an
altered copy, is named in `blocked`, also when the pages served an altered copy of it. So is a held
item whose signature fails later, because discovery then lists other keys. Every sync tries again,
also when the pages have nothing new. An item whose signature is valid and whose own
bytes fail a check is as the publisher signed it: it counts in `rejected`, and is not read again.
While the snapshot left out is the newest one, a sync that receives nothing sets `stale`: the log whose
head it recorded lists more than the pages have served. That takes no request and no ledger.

**The head on Canton.** Only the ledger can say that the host serves the newest snapshot. With a
`ledger` fetcher that reads archived declarations (`jsonApiDeclarationFetcher`,
`pqsDeclarationFetcher`), a sync that receives nothing looks up the newest head it recorded. While
that head is active, nothing newer exists, and the lookup is the only extra request. Once it is
archived, the sync reads the log, and sets `stale` when the host still serves the old head, or
lists snapshots its pages do not serve. Either way, a few minutes of `stale` after a publication are normal. A disclosure check
costs a transaction each time, so it is not made on idle syncs unless you pass `checkIdleHead: true`.

## Testing your integration

`@fairmint/cadf/testing` publishes the spec's example feed in memory and serves it, with real
signatures and anchors, so the consumer verifies it as it would a live feed. Its `fetch` answers
in process: pass it to the consumer, and no port or network is used.

```ts
import { followFeed } from "@fairmint/cadf";
import { createTestFeed } from "@fairmint/cadf/testing";

const testFeed = await createTestFeed({ days: 3 });
const feed = followFeed(testFeed.baseUrl, { fetch: testFeed.fetch });
await feed.sync();

// A correction takes the place of the item it corrects.
await testFeed.correct("2026-12-31", "example.com/companies_onboarded_count", "45");
const { newlyEffective, noLongerEffective } = await feed.sync(); // one item each

// An altered item is never used.
const [altered] = await testFeed.publishDay(); // the next day's items
if (altered) testFeed.tamper(altered.item_id); // served altered from now on
const { ok, blocked, items } = await feed.sync(); // ok is false, and blocked says why
const failed = items.filter((i) => !i.ok); // every item of that day
```

The altered item fails its checks and is stored as rejected (`feed.store.rejected()`). The archive
serves it altered too, so its snapshot fails, and a snapshot that fails holds back everything read in
the same sync: the other items of its day, and any correction of another day. They stay pending
(`feed.store.pending()`), so sync a correction you want to see applied before you tamper. `tamper`
changes only what is served from then on: tamper an item the next sync reads for the first time, since
a follower never polls an item it has already read again.

For code that fetches by URL and takes no `fetch`, `createTestFeed({ listen: true })` serves the
feed on a local port in Node.js (call `close()` when done). The values are synthetic and the signing
key is public: never trust them outside tests.

## Reading an item

Use the items `latest()`, `items()` or `newlyEffective` return: they are verified, not in conflict,
and corrections are applied. Each is a typed `CadfItem` ([SPEC 3](../spec/SPEC.md#3-items),
[SPEC 4](../spec/SPEC.md#4-release-and-held-values)):

| Field | Meaning |
| --- | --- |
| `asset.id`, `metric` | What is measured |
| `dimensions` | How the metric is broken down (`{}` when it is not) |
| `value` | A decimal string such as `"1600000000"` or `"-12.5"`. Keep it a string, or parse it with a decimal library: `parseFloat` loses precision on amounts and share counts |
| `unit` | The value's unit |
| `as_of` | The snapshot instant |
| `period_start`, `period_end` | A flow only: the value is the amount over `[period_start, period_end)`, UTC midnights, start included and end excluded ([SPEC 3.3](../spec/SPEC.md#33-points-and-flows)). A point has neither |
| `release.value_as_of` | The date of the data. It can be earlier than `as_of` when the value has a lag or is held under its release rule. For a flow, the last day of its period |
| `release.next_release_not_before` | The earliest date the next scheduled release can appear, or null when it is frozen. A correction or a new schedule can come sooner, so keep polling |
| `replaces` | Set on a correction: the item it replaces, which is no longer effective |

A **series** is one asset's metric with one set of dimensions in one unit, where the asset is its
`id_scheme` and `id` together: `itemSeriesKey(item)` returns that identity, `seriesOf(items)` groups items by it (oldest first), and `latestBySeries(items)` keeps
the newest of each: a point's newest `as_of`, a flow's newest period at its latest revision
([SPEC 9.6](../spec/SPEC.md#96-reading-flows)). A repeated value with an unchanged `value_as_of` means "not released since"
([SPEC 4.2](../spec/SPEC.md#42-held-values)), never "no activity".

### Points and flows

Every metric is a **point** or a **flow**; its methodology entry says which (`kind`), and a flow's
items carry a period. A point is a level at the cutoff (holders at the end of the day): never add
points. A flow is an amount over its period (shares issued during it): flows add up, but only over
distinct periods ([SPEC 9.6](../spec/SPEC.md#96-reading-flows)). On a day its rule does not release,
the snapshot repeats the last period under a new `item_id` (a hold), so **never sum a flow by
`as_of`**: a held period would count once per day. Read it by period:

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

This is [`demo/examples/flows.mjs`](../demo/examples/flows.mjs), the demo's Code tab "Flows" option.
Any range of whole periods works the same, for example a week:
`sumFlow(items, "2027-01-01T00:00:00Z", "2027-01-08T00:00:00Z")`.

A series' periods are published contiguous from its first `period_start` to its last
`period_end`. Before the first there is no data, not zero; after the last, the time is not yet
released. A period whose only copy did not verify, or is conflicted, leaves a gap in what the reader
holds, and `sumFlow` refuses a range across it.

## Writing to a file or a warehouse

To get rows without writing code, use [`cadf export`](cli.md#cadf-export). In your own program,
a sink takes the items a sync made usable. `@fairmint/cadf/sinks` (Node.js) appends them to a CSV
file (`csvFileSink`, columns `ITEM_CSV_COLUMNS`) or a JSONL file (`jsonlFileSink`, one canonical
item per line); both skip an `item_id` already in the file, so a sync repeated after a crash adds
nothing. `ItemSink`, `itemCsvRow` and `itemJsonlLine` are browser-safe, for another destination.
Write the items, then save the state:

```ts
import { followFeed } from "@fairmint/cadf";
import { jsonlFileSink } from "@fairmint/cadf/sinks";

const feed = followFeed("https://feed.example.com");
const sink = await jsonlFileSink("items.jsonl");
const { newlyEffective } = await feed.sync();
await sink.write(newlyEffective);
```

A correction is appended as a new row (`revision` 2 and up, `replaces` set): the file is a log of
what was verified, and the replaced row stays. How the columns map to warehouse tables, types and
the effective value of a series is in [`data-platform-mapping.md`](data-platform-mapping.md).

## The size of the state

`toJSON()` holds every item received, because corrections, series and replays need them. It grows
by about 1,700 characters per item signed with Ed25519, and 6,000 with ML-DSA-65:

| A feed of 6 items a day | Ed25519 | ML-DSA-65 |
| --- | --- | --- |
| 30 days | 0.3 million characters | 1.1 million |
| 150 days | 1.5 million | 5.4 million |
| 365 days | 3.7 million | 13 million |

A browser's `localStorage` holds about 5 million characters per site and throws when it is full: save
after you showed the values, catch the error, and use IndexedDB for a longer feed. A server that
loads every item into its own database still needs the state to go on verifying.

### Making the state smaller

`store.compact({ keepDays })` keeps the newest days in full and drops the values of older items. Nothing
does it unless you call it. Deliver `newlyEffective` first, then compact, then save:

<!-- prelude
import type { FollowedFeed } from "@fairmint/cadf";
declare const feed: FollowedFeed;
declare function load(items: readonly unknown[]): Promise<void>;
declare function save(state: unknown): void;
-->
```ts
const { newlyEffective } = await feed.sync();
await load(newlyEffective); // a dropped value cannot be read from the state again
feed.store.compact({ keepDays: 90 });
save(feed.toJSON());
```

Measured once on a synthetic feed of 20 items a day, with `keepDays: 90`. The time is that of
`ItemStore.fromJSON` on a busy 4-core machine, so read it as an order of magnitude:

| | Whole state | Load | Compacted | Load |
| --- | --- | --- | --- | --- |
| 1 year, Ed25519 | 14 MB | 1.3 s | 4.5 MB | 0.4 s |
| 5 years, Ed25519 | 71 MB | 8.6 s | 9.1 MB | 0.3 s |
| 1 year, ML-DSA-65 | 46 MB | 2.6 s | 12 MB | 0.6 s |
| 5 years, ML-DSA-65 | 229 MB | 12 s | 17 MB | 0.5 s |

It still grows with the feed, by about 150 bytes per dropped item: its `item_id`, the SHA-256 of
its canonical JSON and, for a correction, the id it replaces. Each snapshot adds its declaration's contract id and
root once.

**Kept in full:** the items of the newest `keepDays` days, counted from the newest effective item (all of them when
`keepDays` is more than the store spans); the
newest older value of each series, so that a series that stopped still has one; the first item received, which
says where in the log the reader began; every item signed with a key that is not recorded yet
([below](#the-keys-a-reader-remembers)); every pending and rejected copy; both copies of an id in conflict; the recorded head and keys; and the log entries still missing
(`PollState.unresolved`).

**What a compacted reader still does as a whole one does.** Every sync gives the same `ok`, `blocked`,
`newlyEffective`, `noLongerEffective`, `recovered` and `unserved`:

- it takes a dropped item served again for a replay, and does not deliver it twice;
- it finds a second signed copy of a dropped item with other bytes: the id is in conflict;
- it applies a correction of a dropped item, however old, and an earlier revision that verifies late stays
  out of effect;
- it checks that the log extends the recorded head, and gets back every snapshot that was left out.

**What it no longer does:**

- `items()`, `store.verified()`, `copiesOf()` and what is computed from them (`seriesOf`, `flowPeriods`,
  `sumFlow`, a sink that is offered `items()`) lack the dropped values. `store.effectiveIds()` still has their ids.
- `latest()` is the same, with one exception: when the publisher signed two different items under every id that
  is kept of a series, `latest()` has no value for it, where a whole state goes back to an older one.
- An earlier version of this library ignores what is left of the dropped items. If you go back to one, start a
  new state.

A state saved by 0.14 or earlier was not compared with the log yet. Compact it after its first sync that received
something, or that sync reads the archives of all dropped items again.

## Limits, retries, cancelling and progress

A request that gets no answer, or 429, 502, 503 or 504, is tried again (`retries`, 2 by default)
after about 0.5 and then 1 second, or after as long as `Retry-After` says. A host that asks for more
than `maxRetryDelayMs` (30 seconds by default) is not waited for: the error's `retryAfterMs` says how long it
asked for. Any other status is an answer and is not asked again.

| Option | Default | Limits |
| --- | --- | --- |
| `timeoutMs` | 30,000 | One try, body included |
| `retries`, `maxRetryDelayMs` | 2, 30,000 | Tries after the first, and the wait before each |
| `maxBodyBytes` | 64 MiB | One response body, after decompression |
| `maxPages` | 1,000 | Feed pages per sync |
| `maxLogPages` | 1,000 | Log pages per read, 10 million entries |
| `concurrency` | 6 | Archive dates read at once |

A first read of a long feed asks for one archive per date. On a host with a strict rate limit, or in
a job with a time limit, pass a small `maxPages` (and `concurrency: 1`): each sync then reads that
many pages and the archives of their dates, and keeps what it verified. Save the state after each,
and go on until `complete`.

Every request has a deadline, 30 seconds by default (`timeoutMs`; `Infinity` for none), body
included, even with a `fetch` that ignores the abort signal. Pass `signal` to cancel, for example when a component
unmounts:

<!-- prelude
import { type FollowState, followFeed } from "@fairmint/cadf";
declare const url: string;
declare const state: FollowState | null;
-->
```ts
const controller = new AbortController();
const feed = followFeed(url, { state });
feed.sync({ signal: controller.signal }).catch(() => {}); // ConsumerError once aborted
// later: controller.abort();
```

Every function also takes `fetch` (default `globalThis.fetch`), for a proxy, a host
allowlist or a test. A server-side consumer fetches only URLs from discovery, from the feed's own
pages and archive, and the methodology URL of an item whose signature verified; a `fetch` that
refuses private address ranges closes off the rest.

`onEvent` reports each step as it happens, for a progress display: every HTTP `request` and its
`response` (one pair per try), `discovered`, `polled`, each item `verified`, the `log` read, each `archive` checked, each item
`stored`, and each item `recovered` from an archive. When a snapshot is published during a sync, the
log and the archives it changed are read again, and reported again. A throw from it fails the sync and changes nothing: the `stored` events come once every
item is stored, and a throw from one undoes the sync.

## The parts

`followFeed` is built from these, for a caller that keeps its own state:

```ts
import {
  discover,
  ItemStore,
  type PollState,
  type RecordedHead,
  selectFeed,
  syncFeed,
} from "@fairmint/cadf";

const store = new ItemStore(); // or ItemStore.fromJSON(saved)
let state: PollState | null = null; // the first sync starts at the reserved cursor `start`
let heads: readonly RecordedHead[] = []; // the log heads earlier syncs recorded

const discovery = await discover("https://feed.example.com"); // every sync: keys rotate
const feed = selectFeed(discovery, "example-equity"); // omit the id when there is one feed
const result = await syncFeed({ discovery, feed, store, state, heads });
state = result.state; // the cursor, how much of the log was compared, and what is still missing
heads = result.heads; // save state, heads and store.toJSON() (items and keys): the next sync checks the log extends every head
if (!result.ok) console.warn(result.blocked); // what holds items back
for (const item of result.items) if (!item.ok) console.warn(item.verification.itemId, item.problems);
const current = store.items(); // verified, unconflicted, corrections applied
```

| Step | Function | What it does |
| --- | --- | --- |
| Find the feed | `discover`, `selectFeed` | Fetches and checks the discovery document (schema, feed ids and key ids listed once) |
| Poll | `pollFeed(feed, state, { discovery })` | `?since=start` the first time, then the stored cursor; follows `next` while `has_more`; sends `If-None-Match` when the stored cursor last returned an empty page, so an idle poll is one `304`. Checks each page's envelope as `cadf validate` does (the feed schema without its items, and its feed, network, publisher, signing key and spec version against discovery) and throws on one that fails. Every entry of `items` is returned, one that is not an object included: it is that item's own failure in `verifyItem`, and the rest of the page syncs |
| Check an item | `verifyItem(raw, context)` | VERIFY "Check an item": schema, id, signature (Ed25519 or ML-DSA-65) under the discovery key named by `key_id` and valid at the anchor's record time, inclusion in the anchor's root with the RFC 6962 path shape, the methodology's hash and entry (fetched only once the signature passed), the kind and period against that entry, the release block and the profile |
| Check the log | `verifyLog(feed, { discovery, heads, ledger })` | VERIFY "Check the log": reads `log_url`, rebuilds the log to its head's `history.root`, checks that it extends every head recorded before (`heads`, kept from `SyncResult.heads`) and, with a `ledger` fetcher, confirms the head on Canton; a route A fetcher that reads archived declarations (`readsArchived`) also checks that the head's `previous`, while the participant still holds it, is a prefix of the log (route A step 3), one that lists active declarations also runs the fork check, and a listing that fails fails the log. Its `candidateHeads` add the head before any snapshot is checked: persist `SyncResult.heads` instead. When the ledger shows the head archived, or another active declaration, the log is read once more: a snapshot may have been published since |
| Check a date | `verifyArchive(feed, date, { discovery, bind, log })` | VERIFY "Check a snapshot": the document's `feed_id` and date, each revision's root rebuilt from its items and padding, the `supersedes` chain, each correction replacing the latest earlier revision, every archived item checked in full as `verifyItem` does and bound to its snapshot (an archived item of another feed fails its snapshot, a snapshot problem, not only that item), and each item in `bind` matched to the archived item under the declaration its anchor names. With the checked `log`, each snapshot's `log_index` entry, `log_proof` and `consistency_proof`, and every log entry of the date served (a document problem). A document problem fails every binding |
| Keep items | `ItemStore` | Deduplicates on `item_id`, keeps each copy's status, applies corrections, remembers the keys, and gets smaller with `compact` |
| All of it | `syncFeed` | Poll, check, read the log, bind, store. A feed page that cannot be read or fails its envelope throws `ConsumerError`, so no head is recorded and nothing is stored. Archives are read a few at a time and checked in date order, 24 dates to a batch; an archive or a log that names a snapshot the other does not have yet has both read again, a few times; each log read must extend every one read before it in the sync, one that failed included. `SyncResult.heads` is the `heads` passed in, with this sync's head in place of the feed's earlier ones (its log extends them) when (VERIFY "Check the log" step 4) the log rebuilt and extends every recorded head, the ledger check (if any) confirmed the head, the head's `previous` (a `readsArchived` fetcher, while the participant holds it) is a prefix of its log, the fork check (a listing fetcher) found no active declaration but the head, every archive read served every log entry of its date and has the feed's id and the date asked for (an archive that cannot be read serves none: it holds the head back when the log has an entry of its date, and not when it was read only for an item with a made-up date), every snapshot checked (for polled items and rechecked held copies alike) passed its log proof, consistency proof and root rebuild and holds only items of the feed, and every item whose own checks passed bound to its snapshot. An item that fails only its own checks does not hold the head back. When a batch fails, the head of the batches before it is recorded and their items are verified; every other item this sync checked stays pending with a `log: head not recorded: ...` problem |

## Item ids and copy status

Consumers dedupe on `item_id`, and a publisher never serves two different items under one id
([SPEC 3.1](../spec/SPEC.md#31-item-ids)). The store keeps every copy it receives with a status:

| Status | When | Checked again |
| --- | --- | --- |
| `verified` | Every check passed and the item is bound to its archived snapshot | No |
| `pending` | A check failed that can pass later: the archive or methodology could not be fetched, the signing key is not in discovery yet, or the archive does not hold the item yet | On every sync (`store.pending()`) |
| `rejected` | The copy's own bytes fail: schema, id, signature, inclusion, release block or profile. An item with no canonical form (a JSON number) is always rejected | Never (`store.rejected()`) |

Anyone on the network path can serve an item under a key id nobody published, so such a copy stays
pending for a week after it was first held (`UNKNOWN_KEY_GRACE_MS`) and is rejected after that. A
pending copy that still fails its own checks causes no archive request of its own. The store keeps at most 8
unverified copies per id, and in all at most 1,000 copies that are rejected or whose signature did
not verify (`UnverifiedCopy.signed` false): anyone can make those. It drops rejected copies first,
then pending ones, oldest first. A signed pending copy does not count towards the 1,000 and is never dropped
for them, since the cursor has moved past it. A held copy whose signature fails later, because
discovery then lists other keys, stays pending for the same week while the log read does not list its
snapshot.

| Received | Outcome |
| --- | --- |
| Bytes not held under this id | `added`, with its status |
| The same bytes as a held copy | `replay`: nothing added, but a passing check upgrades the held copy to `verified` |
| A verified copy whose bytes differ from another verified copy | `conflict`: the publisher signed two items under one id, and no copy of it is effective again |

Only verified copies conflict. A copy that fails its checks proves nothing about the publisher
(anyone on the network path can serve one), so it never displaces the verified copy. A correction
retires the item its signed `replaces` names once a verified copy of it is held, and a verified later
revision of a metric and date retires every earlier one ([SPEC 8](../spec/SPEC.md#8-corrections)).
A page's `supersessions` are not signed and retire nothing on their own: one no verified correction
confirms is listed by `store.unconfirmedSupersessions()` (and, for the pages a sync read,
`SyncResult.unconfirmedSupersessions`), worth a warning. The store keeps the newest 1,000 of these.

### The keys a reader remembers

A key id names one key for the life of a feed ([SPEC 7](../spec/SPEC.md#7-signatures)), and discovery, which lists
the keys, is not signed. A host that controls it could list a key of its own under the publisher's id, sign
a broken copy of a correction with it, and have the reader take the correction for the publisher's own
mistake. So the store keeps the public key and algorithm of each key id it holds a verified item of
(`store.keys()`, in `toJSON()`):

- A discovery document that lists another key under one of these ids, for a feed it lists, is refused: the sync throws
  `ConsumerError` before it reads a page, and changes nothing. The next sync goes on as soon as the host lists the
  right key again.
- A rotation uses a new key id and just works, also when the publisher drops the old key from discovery. A
  copy that fails for good under a key no item was accepted under yet settles nothing: its log entry stays
  unresolved, `ok` is false, and its archive is read again on each sync. The sync after one that verified an
  item under that key settles it. So does a week (`UNKNOWN_KEY_GRACE_MS`) after the reader first read the
  entry with the same items from the archive, for a publisher that signed nothing else with that key. The state
  keeps that time per entry (`PollState.failing`), for at most 1,000 entries at once. An entry that then shows
  other items starts a new week.
- A state saved before 0.16 has no keys. The next sync checks each listed key against every item held under its
  id, and records it when all of them verify. Until then `compact` keeps those items in
  full. In two cases that lasts, and a new state is the way out:
  - two keys signed the items: neither is recorded, and the first sync of each new process checks the items again,
    which can take seconds for thousands of items;
  - discovery no longer lists the key that signed them: it cannot be recorded.
- A key is recorded and accepted per feed, so one store can hold the feeds of publishers that use the same key id.
  Discovery that lists two feeds together does not make a key accepted for one count for the other.
- `syncFeed` records the keys of the feed it syncs. A store you fill with `add` alone needs
  `store.recordKeys(discovery.keys, feedIds)` before `compact` drops anything. It records a key only when every
  verified item the feed has under its id verifies with it.

**What stays out of reach.** A reader trusts the keys of its first sync, and a new key id once an item verified
under it. So a host can still do harm when it lies

- from the very first sync, or in the first sync after a rotation: it lists its own key under the publisher's id and
  signs items with it. The sync throws once discovery is honest again: start again with a new state;
- in more than one sync, with a key of its own under a new id: once an item verified under it, a broken
  correction signed with it is forgotten;
- in one sync, by signing items again under a new id: once the reader has the publisher's own copy
  too, the two are in conflict and neither is used. `SyncResult.conflicted` counts them;
- for more than a week, by showing only a broken copy of a correction, signed with a key of its own under a new id,
  in its pages or only in its archive. The reader then settles without the correction, `ok` is true, and it does not
  take the publisher's own copy later. `SyncResult.rejected` counts the broken copy, and `SyncResult.unserved` names
  one that only the archive holds, or that the store dropped past its limit, in the sync that settled it.

Passing `expect` and `ledger` narrows this. The head on Canton then proves that the log, and so the content of
every item in it, is that party's, so the host cannot invent a value or a history, from the first sync on. The
ledger names a key by its id only, so it does not prove the key itself: a host can still hold a correction back, and
only a reader that knew the key before notices.

The saved state is versioned (version 2). `ItemStore.fromJSON` and `followFeed` refuse a version
they do not know.

## What verification proves

A verified item was signed by a key the publisher lists, is committed in the snapshot root its
declaration names, and follows the methodology it cites. The snapshot is also an entry of the
history log the feed's head commits to, and that log
extends every log the consumer saw before: `followFeed` keeps the newest head it verified in its state
(`FollowState.heads`), so a publisher that rebuilt its history fails the next sync. An item whose
log fails, or whose head this sync did not keep, stays pending. A head is kept only when its log,
ledger and fork checks, every snapshot checked and every item binding passed; an item that fails
only its own checks (a bad signature) is held, and does not stop the head from being kept.

None of that touches Canton: by default the consumer checks what the feed serves, and does not
confirm that the head is on the ledger and active. That takes a party on Canton, in one of two ways
([VERIFY, "Check a declaration on Canton"](../spec/VERIFY.md#check-a-declaration-on-canton)):

| | Observer of the declarations | Any other party on Canton |
| --- | --- | --- |
| Who | A party the publisher lists in discovery `observer_parties` | Any party that can submit on a participant connected to the declarations' synchronizer |
| Notified of a new snapshot by | Its own ledger stream: each new declaration reaches it | The feed: poll with `If-None-Match` (`pollFeed`, `syncFeed`); a new date or revision is the signal |
| Confirms by | Reading the head (`/v2/events/events-by-contract-id`), route A. It can read an archived declaration too, until its participant prunes it | Exercising `CadfDeclaration_Check` with the head's `created_event_blob` as a disclosed contract, route B. Only an active declaration passes: the head |
| Costs | A read | One transaction per check (traffic); the publisher's participant sees who checked |
| Needs | The publisher to add the party as an observer; its participant vets cadf-declaration | Its participant and the publisher's to vet cadf-declaration 0.6.0, the package the check runs (pinned by package id) |
| Reference tool | `cadf validate --ledger` | `cadf validate --ledger --disclosure` |

One check of the head covers every snapshot: the head is active, and its log
holds the entry of every earlier declaration, archived or not. A declaration that was advanced is
no longer active, and that is not a failure. A non-observer checks once per new head, after a sync
reports a new date: running the check on every poll would cost a transaction each time and tell
the publisher's participant how often the reader looks.

From code, give `followFeed` a ledger fetcher: each sync that reads the log then confirms its head.
Tell it with `expect` whose feed it is. Discovery names the publisher, the network and the keys, and
the host serves discovery, so a host that was taken over can name another party and pass every
check against it. `followFeed` keeps the party and network of its first sync in the state and
refuses others from then on; `expect` makes that hold for the first sync too. Both prove the publisher
only together with `ledger`: without a ledger check a host can keep the names and serve its own
keys.

`jsonApiDeclarationFetcher` from `@fairmint/cadf/validate` reads through the Ledger JSON API v2
(route A); `disclosureDeclarationFetcher` is route B:

```ts
import { followFeed } from "@fairmint/cadf";
import { jsonApiDeclarationFetcher } from "@fairmint/cadf/validate";

const ledger = jsonApiDeclarationFetcher({
  url: "https://participant.example.com/api/json-api",
  token: async () => process.env.LEDGER_TOKEN ?? null,
  readAs: ["observer-party::1220..."],
});
const feed = followFeed("https://feed.example.com", {
  ledger,
  expect: { partyId: "example-publisher::1220...", network: "mainnet" }, // from the publisher, not from its host
});
const { log } = await feed.sync();
const head = log?.ledger;
if (head?.status === "confirmed") console.log("head active on Canton", log?.log?.head.contract_id);
else if (log && !log.ok) console.warn("log or head failed", log.problems);
else if (head?.status === "uncheckable") console.warn("head not checkable", head.reason);
```

A consumer that already runs the [Participant Query Store](https://docs.canton.network/appdev/reference/pqs-sql-reference)
(PQS) reads the declarations from its database instead. `pqsDeclarationFetcher` takes the one thing
it needs from you, a `query(sql, params)` function (a `pg` pool's `query` fits), so the package
adds no Postgres driver. It calls PQS's SQL API, `lookup_contract` and `active`, and is a
route A reader: it sees what the participant PQS follows sees, active or archived until pruned.

<!-- prelude
declare const pool: {
  query(sql: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}; // a pg Pool
-->
```ts
import { followFeed } from "@fairmint/cadf";
import { pqsDeclarationFetcher } from "@fairmint/cadf/validate";

const ledger = pqsDeclarationFetcher({
  query: async (sql, params) => (await pool.query(sql, [...params])).rows,
});
const feed = followFeed("https://feed.example.com", { ledger });
```

PQS stores a transaction's ledger effective time, not its record time, so this reader does not
compare a declaration's create against the served `update_id` and `record_time`; the lookup says
so in its warnings. Everything else is checked as with the JSON API: template and package,
publisher, feed, root and `history`, and the fork check.

`SyncResult.log` is null when the sync read no log: it had no new or held item, and the head it
recorded before is still active (or was not looked up).

`cadf validate` and `validateFeed` take the same `expect`. A plain run reads the newest page and its
snapshots only, and its result line says so (`PASS (1 of 60 snapshots checked; use --since start for
all)`); a run with `--since start` also fails when the pages leave out a snapshot the log lists.

Route B depends on the publisher. If its participant has not vetted cadf-declaration 0.6.0,
Canton's routing refuses the check before submission, with `INVALID_PRESCRIBED_SYNCHRONIZER_ID`
(when the feed serves `synchronizer_id`) or `NO_SYNCHRONIZER_FOR_SUBMISSION`, whose cause says
some packages are not known to all informees: the feed cannot be checked by disclosure, only the
publisher can change that, and `cadf validate --ledger --disclosure` reports the head as not
checked rather than as a setup error. It recognizes that reason by Canton's message text; a routing
refusal for any other reason is reported as a failed lookup. A checker whose own participant does not
vet 0.6.0 gets the same refusal, so vet it before checking. The check also confirms the
declaration's package only when the feed serves `template_id`; without it the validator fails the
package check, and route A is the way to check.
