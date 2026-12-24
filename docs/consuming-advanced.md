# Reader reference

[Docs](README.md) › [Read a feed](consuming.md) › Reader reference

Details of `@fairmint/cadf/consumer` that most readers never need. Types and options are in the
[API reference](https://fairmint.github.io/cadf/api/).

| Section | Look here when |
| --- | --- |
| [The size of the state](#the-size-of-the-state) | The saved state gets too large |
| [Limits, retries, cancelling and progress](#limits-retries-cancelling-and-progress) | A host is slow or strict, or you show progress |
| [The parts](#the-parts) | You keep your own state, or want one step only |
| [Item ids and copy status](#item-ids-and-copy-status) | An item is pending, rejected or in conflict |
| [The keys a reader remembers](#the-keys-a-reader-remembers) | A sync refuses a key, or you assess the attacks that remain |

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
| Find the feed | `discover`, `selectFeed` | Fetches and checks the discovery document |
| Poll | `pollFeed(feed, state, { discovery })` | Reads from the stored cursor to the end. An idle poll is one `304` |
| Check an item | `verifyItem(raw, context)` | [VERIFY, "Check an item"](../spec/VERIFY.md#check-an-item) |
| Check the log | `verifyLog(feed, { discovery, heads, ledger })` | [VERIFY, "Check the log"](../spec/VERIFY.md#check-the-log), and the head on Canton with a `ledger` |
| Check a date | `verifyArchive(feed, date, { discovery, bind, log })` | [VERIFY, "Check a snapshot"](../spec/VERIFY.md#check-a-snapshot), and binds the items in `bind` to it |
| Keep items | `ItemStore` | Deduplicates on `item_id`, applies corrections, remembers keys |
| All of it | `syncFeed` | Poll, check, read the log, bind, store |

<details>
<summary>What each part does exactly</summary>

- **`pollFeed`** asks `?since=start` the first time, then the stored cursor, and follows `next` while `has_more`. It sends
  `If-None-Match` when the stored cursor last returned an empty page. It checks each page's envelope as `cadf validate`
  does and throws on one that fails. Every entry of `items` is returned, also one that is not an object: that is the item's
  own failure in `verifyItem`, and the rest of the page syncs.
- **`verifyItem`** checks the schema, the id, the signature (under the discovery key named by `key_id`, valid at the anchor's
  record time), the inclusion in the anchor's root, the methodology's hash and entry (fetched only once the
  signature passed), the kind and period against that entry, the release block and the profile.
- **`verifyLog`** reads `log_url`, rebuilds the log to its head's `history.root`, and checks that it extends every head
  recorded before. With a `ledger` fetcher it confirms the head. One that reads archived declarations (`readsArchived`) also
  checks that the head's `previous` is a prefix of the log, while the participant still holds it. One that lists active
  declarations also runs the fork check, and a listing that fails fails the log. Its `candidateHeads` add the head before any
  snapshot is checked: persist `SyncResult.heads` instead. When the ledger shows the head archived, or another active
  declaration, the log is read once more: a snapshot may have been published since.
- **`verifyArchive`** checks the document's `feed_id` and date, each revision's root rebuilt from its items and padding, the
  `supersedes` chain, each correction replacing the latest earlier revision, and every archived item in full. An archived
  item of another feed fails its snapshot, not only that item. With the checked `log`, it also checks each snapshot's
  `log_index` entry, `log_proof` and `consistency_proof`, and that every log entry of the date is served. A problem of the
  document fails every binding.
- **`syncFeed`** throws `ConsumerError` for a page that cannot be read or fails its envelope, and then stores nothing.
  Archives are read a few at a time and checked in date order, 24 dates to a batch. An archive or a log that names a
  snapshot the other does not have yet has both read again, a few times. Each log read must extend every one read
  before it in the sync, one that failed included.

`SyncResult.heads` is the `heads` passed in, with this sync's head in place of the feed's earlier ones once all of these
passed (VERIFY, "Check the log", step 4):

1. The log rebuilt, and extends every recorded head.
2. The ledger check, the prefix check and the fork check, as far as the fetcher makes them.
3. Every archive read has the feed's id and the date asked for, and serves every log entry of its date. One that
   cannot be read holds the head back when the log has an entry of its date.
4. Every snapshot checked passed its log proof, consistency proof and root rebuild, and holds only items of the feed.
5. Every item whose own checks passed bound to its snapshot.

An item that fails only its own checks does not hold the head back. When a batch fails, the head of the batches before
it is recorded and their items are verified; every other item this sync checked stays pending.

</details>

## Item ids and copy status

Consumers dedupe on `item_id`, and a publisher never serves two different items under one id
([SPEC 3.6](../spec/SPEC.md#36-item-ids)). The store keeps every copy it receives with a status:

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

## The keys a reader remembers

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
