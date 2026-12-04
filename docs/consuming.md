# Consuming a CADF feed

This page is informative. It shows how a reader follows a CADF feed and checks what it receives
with `@fairmint/cadf/consumer`, which runs in a browser, a worker or Node.js 22+. The rules are in
[`spec/SPEC.md`](../spec/SPEC.md) and [`spec/VERIFY.md`](../spec/VERIFY.md); where this page and
the specification differ, the specification wins.

## Start from discovery

A publisher serves one discovery document per base URL, and it lists every feed served there
([SPEC 9](../spec/SPEC.md#9-documents-and-routes)). A consumer stores the base URL and the feed id it
follows, and nothing else about the layout: each feed's page, Atom and archive URLs come from the
discovery document, and a methodology's URL comes from the items that cite it.

```ts
import { discover, ItemStore, type PollState, selectFeed, syncFeed } from "@fairmint/cadf/consumer";

const discovery = await discover("https://feed.example.com"); // or the discovery URL itself
const feed = selectFeed(discovery, "example-equity"); // omit the id when there is one feed
```

## Poll, verify, store

`syncFeed` is one consumer step: it polls from the stored state, verifies each item it received,
checks each new date against the archive, and adds each item to the store. Keep `state` and the
store between steps (`store.toJSON()` and `ItemStore.fromJSON` serialize it).

```ts
const store = new ItemStore();
let state: PollState | null = null; // the first sync starts at the reserved cursor `start`

const result = await syncFeed({ discovery, feed, store, state });
state = result.state; // { cursor, etag }: store it with the items
for (const { verification, archiveProblems } of result.items) {
  if (!verification.ok || archiveProblems.length > 0) {
    // Report it: the item is held but never effective.
  }
}
const current = store.effective(); // verified, unconflicted, corrections applied
```

| Step | Function | What it does |
| --- | --- | --- |
| Find the feed | `discover`, `selectFeed` | Fetches and checks the discovery document (schema, feed ids and key ids listed once) |
| Poll | `pollFeed(feed, state)` | `?since=start` the first time, then the stored cursor; follows `next` while `has_more`; sends `If-None-Match` when the stored cursor last returned an empty page, so an idle poll is one `304` |
| Check an item | `verifyItem(raw, context)` | VERIFY "Check an item": schema, id, Ed25519 signature under the discovery key named by `key_id` and valid at the anchor's record time, inclusion in the anchor's root with the RFC 6962 path shape, the methodology's hash and entry, the release block and the profile |
| Check a date | `verifyArchive(feed, date, { bind })` | VERIFY "Check a snapshot": the document's `feed_id` and date, each revision's root rebuilt from its items and padding, the `supersedes` chain, every archived item checked in full as `verifyItem` does and bound to its snapshot, and each item in `bind` matched to the archived item under the declaration its anchor names. A document problem fails every binding |
| Keep items | `ItemStore` | Deduplicates on `item_id`; applies corrections |
| All of it | `syncFeed` | Poll, check, bind, store |

Every network call takes an optional `fetch` (default `globalThis.fetch`), for a proxy, a retry
policy or a test. A page the consumer cannot read throws `ConsumerError` and leaves the stored state
as it was, so retrying is safe.

## Item ids

Consumers dedupe on `item_id`, and a publisher never serves two different items under one id
([SPEC 3.1](../spec/SPEC.md#31-item-ids)). The store holds to both:

| Received | Outcome |
| --- | --- |
| A new id | `added` |
| A held id with the same canonical JSON as a held copy | `replay`: skipped |
| A held id with other bytes | `conflict`: the copy is kept beside the others, nothing is replaced, and the id is flagged for good |
| An item with no canonical form (a JSON number, an unpaired surrogate) | `conflict`: it can never be compared, so its id is flagged, and any later copy under it stays conflicted |

A flagged id is never effective: which copy is the publisher's is unknown. A correction retires the
item its signed `replaces` names once a verified copy of it is held
([SPEC 8](../spec/SPEC.md#8-corrections)). A page's `supersessions` are not signed and retire nothing
on their own: one no verified correction confirms is listed by `store.unconfirmedSupersessions()`
(and, for the pages a sync read, `SyncResult.unconfirmedSupersessions`), worth a warning.

## What verification proves

A verified item was signed by a key the publisher lists, is committed in the snapshot root its
declaration names, and follows the methodology it cites. Without Ledger API access a consumer cannot
see the declaration itself; `cadf validate --ledger` adds that check for an observer of the
declarations ([VERIFY, "Check a declaration on Canton"](../spec/VERIFY.md#check-a-declaration-on-canton)).
