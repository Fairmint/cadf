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
console.table(
  feed.latest().map((i) => ({ metric: i.metric, value: i.value, unit: i.unit, as_of: i.as_of })),
);
```

`feedId` may be left out when the publisher serves one feed. To poll again later from where the
last sync stopped, save `feed.toJSON()` and pass it back as `followFeed(url, { state })`. `sync()`
returns `newlyEffective`, the items that became usable in this sync: forward those to a database or
a queue. [`demo/examples/cadf-consumer.mjs`](../demo/examples/cadf-consumer.mjs) does both from a
daily cron job, and [`demo/examples/browser.mjs`](../demo/examples/browser.mjs) keeps the state in
`localStorage`; the [demo site](https://fairmint.github.io/cadf/)'s Code tab shows them filled in for any feed.

A sync that cannot read discovery or a page throws `ConsumerError` and changes nothing, so retrying
is safe. Overlapping `sync()` calls run one after another.

Discovery is read again on every sync, which costs one request: a publisher adds a key when it
rotates, and items signed with the new key fail against a discovery document read before. If you
call the parts below yourself, call `discover()` at the start of every sync too.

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
| `release.value_as_of` | The date of the data. It can be earlier than `as_of` when the value has a lag or is held under its release rule |
| `release.next_release_not_before` | The earliest date the value can change, or null when it is frozen |
| `replaces` | Set on a correction: the item it replaces, which is no longer effective |

A **series** is one asset's metric with one set of dimensions in one unit, where the asset is its
`id_scheme` and `id` together: `itemSeriesKey(item)` returns that identity, `seriesOf(items)` groups items by it (oldest first), and `latestBySeries(items)` keeps
the newest of each. A repeated value with an unchanged `value_as_of` means "not released since"
([SPEC 4.2](../spec/SPEC.md#42-held-values)), never "no activity".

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
import { discover, ItemStore, type PollState, selectFeed, syncFeed } from "@fairmint/cadf";

const store = new ItemStore(); // or ItemStore.fromJSON(saved)
let state: PollState | null = null; // the first sync starts at the reserved cursor `start`

const discovery = await discover("https://feed.example.com"); // every sync: keys rotate
const feed = selectFeed(discovery, "example-equity"); // omit the id when there is one feed
const result = await syncFeed({ discovery, feed, store, state });
state = result.state; // { cursor, etag }: save it with store.toJSON()
for (const item of result.items) if (!item.ok) console.warn(item.raw.item_id, item.problems);
const current = store.items(); // verified, unconflicted, corrections applied
```

| Step | Function | What it does |
| --- | --- | --- |
| Find the feed | `discover`, `selectFeed` | Fetches and checks the discovery document (schema, feed ids and key ids listed once) |
| Poll | `pollFeed(feed, state)` | `?since=start` the first time, then the stored cursor; follows `next` while `has_more`; sends `If-None-Match` when the stored cursor last returned an empty page, so an idle poll is one `304` |
| Check an item | `verifyItem(raw, context)` | VERIFY "Check an item": schema, id, Ed25519 signature under the discovery key named by `key_id` and valid at the anchor's record time, inclusion in the anchor's root with the RFC 6962 path shape, the methodology's hash and entry (fetched only once the signature passed), the release block and the profile |
| Check a date | `verifyArchive(feed, date, { discovery, bind })` | VERIFY "Check a snapshot": the document's `feed_id` and date, each revision's root rebuilt from its items and padding, the `supersedes` chain, each correction replacing the latest earlier revision, every archived item checked in full as `verifyItem` does and bound to its snapshot, and each item in `bind` matched to the archived item under the declaration its anchor names. A document problem fails every binding |
| Keep items | `ItemStore` | Deduplicates on `item_id`, keeps each copy's status, applies corrections |
| All of it | `syncFeed` | Poll, check, bind, store |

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

The saved state is versioned. `ItemStore.fromJSON` and `followFeed` read every earlier version, so
an upgrade keeps a consumer's history.

## What verification proves

A verified item was signed by a key the publisher lists, is committed in the snapshot root its
declaration names, and follows the methodology it cites. None of that touches Canton: the consumer
API checks what the feed serves, and does not confirm that the declaration is on the ledger or
still active. That takes a party on Canton, in one of two ways
([VERIFY, "Check a declaration on Canton"](../spec/VERIFY.md#check-a-declaration-on-canton)):

| | Observer of the declarations | Any other party on Canton |
| --- | --- | --- |
| Who | A party the publisher lists in discovery `observer_parties` | Any party that can submit on a participant connected to the declarations' synchronizer |
| Notified of a new snapshot by | Its own ledger stream: each declaration's create reaches it | The feed: poll with `If-None-Match` (`pollFeed`, `syncFeed`); a new date or revision is the signal |
| Confirms a declaration by | Reading it (`/v2/events/events-by-contract-id`), route A | Exercising `CadfDeclaration_Check` with the archive's `created_event_blob` as a disclosed contract, route B |
| Costs | A read | One transaction per check (traffic); the publisher's participant sees who checked |
| Needs | The publisher to add the party as an observer; its participant vets cadf-declaration | Its participant and the publisher's to vet cadf-declaration 0.2.0, the package the check runs (pinned by package id) |
| Reference tool | `cadf validate --ledger` | `cadf validate --ledger --disclosure` |

A non-observer checks each new snapshot's declaration once, after `syncFeed` reports the new date:
running the check on every poll would cost a transaction each time and tell the publisher's
participant how often the reader looks.

From code, `@fairmint/cadf/validate` looks a declaration up and compares it with the archived
snapshot that names it. This observer reads through the Ledger JSON API v2 (route A);
`disclosureDeclarationFetcher` is route B. Each sync returns the archives it checked:

```ts
import { followFeed } from "@fairmint/cadf";
import { declarationMatchErrors, jsonApiDeclarationFetcher } from "@fairmint/cadf/validate";

const ledger = jsonApiDeclarationFetcher({
  url: "https://participant.example.com/api/json-api",
  token: async () => process.env.LEDGER_TOKEN ?? null,
  readAs: ["observer-party::1220..."],
});
const feed = followFeed("https://feed.example.com");
const { archives } = await feed.sync();
for (const { archive } of archives) {
  for (const snapshot of archive?.snapshots ?? []) {
    const discovery = feed.discovery?.document;
    if (!discovery) continue;
    const found = await ledger.fetchDeclaration(snapshot.declaration.contract_id, {
      publisher_party: discovery.publisher.party_id,
      declaration: snapshot.declaration,
    });
    const errors =
      found.status === "active"
        ? declarationMatchErrors(found, snapshot, discovery)
        : [`declaration is ${found.status}`];
    if (errors.length > 0) console.warn(snapshot.declaration.contract_id, errors);
  }
}
```

Route B depends on the publisher. If its participant has not vetted cadf-declaration 0.2.0,
Canton's routing refuses the check before submission, with `INVALID_PRESCRIBED_SYNCHRONIZER_ID`
(when the archive serves `synchronizer_id`) or `NO_SYNCHRONIZER_FOR_SUBMISSION`, whose cause says
some packages are not known to all informees: the feed cannot be checked by disclosure, only the
publisher can change that, and `cadf validate --ledger --disclosure` reports each declaration as not
checked rather than as a setup error. It recognizes that reason by Canton's message text; a routing
refusal for any other reason is reported as a failed lookup. A checker whose own participant does not
vet 0.2.0 gets the same refusal, so vet it before checking. The check also confirms the declaration's package only
when the archive serves `template_id`. A publisher serves it (and `synchronizer_id`) only once its
readers accept them: `@fairmint/cadf` 0.7.0 and later do, while 0.6.0 and earlier refuse such
archives (SPEC 9.4). Without it the validator fails the package check, and route A is the way to
check.
