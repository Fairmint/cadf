# Consuming a CADF feed

This page is informative. It shows how a reader follows a CADF feed and checks what it receives
with `@fairmint/cadf` (the consumer; also at `@fairmint/cadf/consumer`), which runs in a browser, a
worker or Node.js 22+. The rules are in [`spec/SPEC.md`](../spec/SPEC.md) and
[`spec/VERIFY.md`](../spec/VERIFY.md); where this page and the specification differ, the
specification wins.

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
while (!(await feed.sync()).complete);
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
```

`feedId` may be left out when the publisher serves one feed. To poll again later from where the
last sync stopped, save `feed.toJSON()` and pass it back as `followFeed(url, { state })`. `sync()`
returns `newlyEffective`, the items that became usable in this sync: forward those to a database or
a queue. [`demo/examples/cadf-consumer.mjs`](../demo/examples/cadf-consumer.mjs) does both from a
daily cron job, and [`demo/examples/browser.mjs`](../demo/examples/browser.mjs) keeps the state in
`localStorage`; the [demo site](https://fairmint.github.io/cadf/)'s Code tab shows them filled in for any feed.

A sync that cannot read discovery or a page throws `ConsumerError` and changes nothing, so retrying
is safe. A publisher on another spec version is refused at discovery with a message that names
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

const [fresh] = await testFeed.publishDay(); // the next day's items
if (fresh) testFeed.tamper(fresh.item_id); // served altered from now on
await testFeed.correct("2026-12-31", "example.com/companies_onboarded_count", "45");
const { items, newlyEffective, noLongerEffective } = await feed.sync();
const failed = items.filter((i) => !i.ok);
```

The altered item fails its signature and is stored as rejected (`feed.store.rejected()`). The
archive serves it altered too, so the other items of its day stay pending. `tamper` changes only
what is served from then on: tamper an item the next sync reads for the first time, since a
follower never polls an item it has already read again.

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
| `release.next_release_not_before` | The earliest date the value can change, or null when it is frozen |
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
while (!(await feed.sync()).complete);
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
```

This is [`demo/examples/flows.mjs`](../demo/examples/flows.mjs), the demo's Code tab "Flows" option.
Any range of whole periods works the same, for example a week:
`sumFlow(items, "2027-01-01T00:00:00Z", "2027-01-08T00:00:00Z")`.

A series' periods are published contiguous from its first `period_start` to its last
`period_end`. Before the first there is no data, not zero; after the last, the time is not yet
released. A period whose only copy did not verify, or is conflicted, leaves a gap in what the reader
holds, and `sumFlow` refuses a range across it.

## Writing to a file or a warehouse

A sink takes the items a sync made usable. `@fairmint/cadf/sinks` (Node.js) appends them to a CSV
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

## Deadlines, cancelling and progress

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

Every function also takes `fetch` (default `globalThis.fetch`), for a proxy, a retry policy, a host
allowlist or a test. A server-side consumer fetches only URLs from discovery, from the feed's own
pages and archive, and the methodology URL of an item whose signature verified; a `fetch` that
refuses private address ranges closes off the rest.

`onEvent` reports each step as it happens, for a progress display: every HTTP `request` and its
`response`, `discovered`, `polled`, each item `verified`, each `archive` checked, and each item
`stored`. A throw from it fails the sync and changes nothing: the `stored` events come once every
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
state = result.state; // { cursor, etag }
heads = result.heads; // save state, heads and store.toJSON(): the next sync checks the log extends every head
for (const item of result.items) if (!item.ok) console.warn(item.verification.itemId, item.problems);
const current = store.items(); // verified, unconflicted, corrections applied
```

| Step | Function | What it does |
| --- | --- | --- |
| Find the feed | `discover`, `selectFeed` | Fetches and checks the discovery document (schema, feed ids and key ids listed once) |
| Poll | `pollFeed(feed, state, { discovery })` | `?since=start` the first time, then the stored cursor; follows `next` while `has_more`; sends `If-None-Match` when the stored cursor last returned an empty page, so an idle poll is one `304`. Checks each page's envelope as `cadf validate` does (the feed schema without its items, and its feed, network, publisher, signing key and spec version against discovery) and throws on one that fails. Every entry of `items` is returned, one that is not an object included: it is that item's own failure in `verifyItem`, and the rest of the page syncs |
| Check an item | `verifyItem(raw, context)` | VERIFY "Check an item": schema, id, Ed25519 signature under the discovery key named by `key_id` and valid at the anchor's record time, inclusion in the anchor's root with the RFC 6962 path shape, the methodology's hash and entry (fetched only once the signature passed), the kind and period against that entry, the release block and the profile |
| Check the log | `verifyLog(feed, { discovery, heads, ledger })` | VERIFY "Check the log", in a feed with a log (discovery `history` `log`): reads `log_url`, rebuilds the log to its head's `history.root`, checks that it extends every head recorded before (`heads`, kept from `SyncResult.heads`) and, with a `ledger` fetcher, confirms the head on Canton; a route A fetcher that reads archived declarations (`readsArchived`) also checks that the head's `previous`, while the participant still holds it, is a prefix of the log (route A step 3), one that lists active declarations also runs the fork check, and a listing that fails fails the log. A feed with recorded heads whose discovery now says `keep-active` fails: a feed with a log never returns to keep active. Its `candidateHeads` add the head before any snapshot is checked: persist `SyncResult.heads` instead |
| Check a date | `verifyArchive(feed, date, { discovery, bind, log })` | VERIFY "Check a snapshot": the document's `feed_id` and date, each revision's root rebuilt from its items and padding, the `supersedes` chain, each correction replacing the latest earlier revision, every archived item checked in full as `verifyItem` does and bound to its snapshot (an archived item of another feed fails its snapshot, a snapshot problem, not only that item), and each item in `bind` matched to the archived item under the declaration its anchor names. With the checked `log`, each snapshot's `log_index` entry, `log_proof` and `consistency_proof`, and every log entry of the date served (a document problem). A document problem fails every binding |
| Keep items | `ItemStore` | Deduplicates on `item_id`, keeps each copy's status, applies corrections |
| All of it | `syncFeed` | Poll, check, read the log, bind, store. A feed page that cannot be read or fails its envelope throws `ConsumerError`, so no head is recorded and nothing is stored. `SyncResult.heads` is the `heads` passed in, plus this sync's head when (VERIFY "Check the log" step 4) the log rebuilt and extends every recorded head, the ledger check (if any) confirmed the head, the head's `previous` (a `readsArchived` fetcher, while the participant holds it) is a prefix of its log, the fork check (a listing fetcher) found no fork, every archive read served every log entry of its date and has the feed's id and the date asked for (an archive that cannot be read serves none: it holds the head back when the log has an entry of its date, and not when it was read only for an item with a made-up date), every snapshot checked (for polled items and rechecked held copies alike) passed its log proof, consistency proof and root rebuild and holds only items of the feed, and every item whose own checks passed bound to its snapshot. An item that fails only its own checks does not hold the head back. When the head is not recorded, every item of the feed this sync checked stays pending with a `log: head not recorded: ...` problem. A feed with recorded heads whose discovery now says `keep-active` fails even with `checkArchive: false` |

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
pending copy that still fails its own checks causes no archive request. The store keeps at most 8
unverified copies per id and 1000 in all, and drops rejected copies first, then pending copies whose
signature did not verify (`UnverifiedCopy.signed`), oldest first.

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
`SyncResult.unconfirmedSupersessions`), worth a warning.

The saved state is versioned (version 2). `ItemStore.fromJSON` and `followFeed` refuse a version
they do not know; a later release that changes the state reads this version too, so an upgrade
keeps a consumer's history.

## What verification proves

A verified item was signed by a key the publisher lists, is committed in the snapshot root its
declaration names, and follows the methodology it cites. In a feed with a history log (discovery
`history` `log`), the snapshot is also an entry of the log the feed's head commits to, and that log
extends every log the consumer saw before: `followFeed` keeps each head it verified in its state
(`FollowState.heads`), so a publisher that rebuilt its history fails the next sync. An item whose
log fails, or whose head this sync did not keep, stays pending. A head is kept only when its log,
ledger and fork checks, every snapshot checked and every item binding passed; an item that fails
only its own checks (a bad signature) is held, and does not stop the head from being kept.

None of that touches Canton: by default the consumer checks what the feed serves, and does not
confirm that the head (or, in a feed that keeps every declaration active, each declaration) is on
the ledger and active. That takes a party on Canton, in one of two ways
([VERIFY, "Check a declaration on Canton"](../spec/VERIFY.md#check-a-declaration-on-canton)):

| | Observer of the declarations | Any other party on Canton |
| --- | --- | --- |
| Who | A party the publisher lists in discovery `observer_parties` | Any party that can submit on a participant connected to the declarations' synchronizer |
| Notified of a new snapshot by | Its own ledger stream: each new declaration reaches it | The feed: poll with `If-None-Match` (`pollFeed`, `syncFeed`); a new date or revision is the signal |
| Confirms by | Reading the head (`/v2/events/events-by-contract-id`), route A. It can read an archived declaration too, until its participant prunes it | Exercising `CadfDeclaration_Check` with the head's `created_event_blob` as a disclosed contract, route B. Only an active declaration passes: in a feed with a log, the head |
| Costs | A read | One transaction per check (traffic); the publisher's participant sees who checked |
| Needs | The publisher to add the party as an observer; its participant vets cadf-declaration | Its participant and the publisher's to vet cadf-declaration 0.5.0, the package the check runs (pinned by package id) |
| Reference tool | `cadf validate --ledger` | `cadf validate --ledger --disclosure` |

In a feed with a log, one check of the head covers every snapshot: the head is active, and its log
holds the entry of every earlier declaration, archived or not. A declaration that was advanced is
no longer active, and that is not a failure. A non-observer checks once per new head, after a sync
reports a new date: running the check on every poll would cost a transaction each time and tell
the publisher's participant how often the reader looks.

From code, give `followFeed` a ledger fetcher: each sync then confirms the head of the log it read.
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
const feed = followFeed("https://feed.example.com", { ledger });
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

`SyncResult.log` is null when the sync checked no archive (no new or held item) or the feed keeps
no log. For a feed that keeps every declaration active, look each snapshot's declaration up and
compare it with the archived snapshot that names it, as
[`demo/examples/canton-ledger.mjs`](../demo/examples/canton-ledger.mjs) does with
`declarationMatchErrors`.

Route B depends on the publisher. If its participant has not vetted cadf-declaration 0.5.0,
Canton's routing refuses the check before submission, with `INVALID_PRESCRIBED_SYNCHRONIZER_ID`
(when the feed serves `synchronizer_id`) or `NO_SYNCHRONIZER_FOR_SUBMISSION`, whose cause says
some packages are not known to all informees: the feed cannot be checked by disclosure, only the
publisher can change that, and `cadf validate --ledger --disclosure` reports the head as not
checked rather than as a setup error. It recognizes that reason by Canton's message text; a routing
refusal for any other reason is reported as a failed lookup. A checker whose own participant does not
vet 0.5.0 gets the same refusal, so vet it before checking. The check also confirms the
declaration's package only when the feed serves `template_id`; without it the validator fails the
package check, and route A is the way to check.
