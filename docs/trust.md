# What verification proves

[Docs](README.md) › [Read a feed](consuming.md) › What verification proves

`followFeed` checks the first three layers on its own. The fourth needs a party on Canton.

```mermaid
flowchart TB
  item["1. The item<br/>signed by a key the publisher lists,<br/>published under the methodology it cites"]
  snapshot["2. The snapshot<br/>the item is under its Merkle root"]
  log["3. The history log<br/>holds the snapshot, and extends<br/>every log you saw before"]
  ledger["4. The ledger<br/>the log's head is on Canton, active,<br/>and signed by the publisher"]
  item --> snapshot --> log -.->|"your party on Canton"| ledger
```

| You want to be sure that | You need |
| --- | --- |
| Nobody changed a number on the way | Nothing more: every sync checks it |
| The publisher does not rewrite its past | [The saved state](consuming.md#go-on-where-you-stopped) |
| It is the publisher you think it is | [`expect`](#know-whose-feed-it-is), together with the ledger check |
| The host shows you the newest snapshot | [The ledger check](#confirm-it-on-canton), or [an alert on age](#detect-a-stale-feed) |
| The number itself is right | Something else: no check of a feed can show it ([more](concepts.md#what-verification-proves-and-what-it-does-not)) |

<details>
<summary>When exactly an item counts as verified, and a head is recorded</summary>

`followFeed` keeps the newest head it verified in its state (`FollowState.heads`), so a publisher that rebuilt its
history fails the next sync. A head is kept once its log rebuilt, extends every head kept before, and passed the ledger and
fork checks where they ran. While the log fails, new items stay pending.

A smaller failure does not stop the head from being kept. An item that fails only on a feed page is held back alone. An
archive that is missing or fails, for example because it holds an altered item, holds back the items of its own snapshot.

`SyncResult.log` is null when the sync read no log: it had no new or held item, and the head it recorded before is
still active (or was not looked up).

</details>

## Know whose feed it is

The publisher's party, network and keys come from discovery, which the host serves. A host that was taken over can name
another party and pass every check against it. So tell the reader whom you expect, from a source that is not the host:

<!-- prelude
import type { FollowOptions } from "@fairmint/cadf";
declare const ledger: NonNullable<FollowOptions["ledger"]>;
-->
```ts
import { followFeed } from "@fairmint/cadf";

const feed = followFeed("https://feed.example.com", {
  expect: { partyId: "example-publisher::1220...", network: "mainnet" },
  ledger, // see "Confirm it on Canton"
});
```

`expect` proves the publisher only together with `ledger`: without it a host can keep the names and serve its own keys.
Without `expect`, the state keeps the party and network of the first sync and refuses others from then on.
`cadf validate` takes the same as `--party` and `--network`.

### Start from a CNS name

A publisher may write its discovery URL to its CNS (Canton Name Service) entry
([SPEC 9.1](../spec/SPEC.md#91-discovery)). `discoverByCns` reads the entry from a Scan API you trust and throws unless
the host serves for the party that owns the entry:

```js
import { discoverByCns, followFeed } from "@fairmint/cadf";

const found = await discoverByCns("example.unverified.cns", "https://scan.sv-1.example.net");
const feed = followFeed(found.url, { feedId: "example-equity", cns: found.cns });
```

On the command line: `cadf validate --cns <name> --scan-url <url>`. This shows that the host speaks for the party, not
that the party signed what it serves. The ledger check does that.

<details>
<summary>Details</summary>

The Scan API is read over https; plain http only for a loopback host. Each sync reads discovery again and throws, before
reading any page, unless its publisher is still the entry's owner. If you call `syncFeed` yourself, pass the
`discoverByCns` result as its `discovery` at each sync, never a document read by a separate `discover` call.

</details>

## Confirm it on Canton

A feed has one active declaration, its head, and the head's log holds every snapshot so far. So **one check of the
head covers the whole feed**. An older declaration that is no longer active is not a failure.

The publisher's participant confirms the check, so a check shows that the publisher vouches for the head now. It does not
show when the head was created, or that no other one exists: an observer sees only the declarations that name it, and any
other party only the one it is served. Your own evidence is the heads you record: the next log must extend them, and you can
compare them with those of another reader.

| | Observer of the declarations | Any other party on Canton |
| --- | --- | --- |
| Who | A party the publisher lists in discovery `observer_parties` | Any party that can submit on a participant connected to the declarations' synchronizer |
| Notified of a new snapshot by | Its own ledger stream: each new declaration reaches it | The feed: poll with `If-None-Match` (`pollFeed`, `syncFeed`); a new `as_of` or revision is the signal |
| Confirms by | Reading the head (`/v2/events/events-by-contract-id`), route A. It can read an archived declaration too, until its participant prunes it | Exercising `CadfDeclaration_Check` with the head's `created_event_blob` as a disclosed contract, route B. Only an active declaration passes: the head |
| Costs | A read | One transaction per check (traffic); the publisher's participant sees who checked |
| Needs | The publisher to add the party as an observer; its participant vets cadf-declaration | Its participant and the publisher's to vet cadf-declaration 0.6.0, the package the check runs (pinned by package id), and the publisher's to be online |
| Reference tool | `cadf validate --ledger` | `cadf validate --ledger --disclosure` |

From code, give `followFeed` a ledger fetcher. Each sync that reads the log then confirms its head:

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

`disclosureDeclarationFetcher` is the same for a party that is not an observer (route B). Check once per new head, after
a sync reports a new snapshot: each check costs a transaction, and tells the publisher's participant that you looked.

<details>
<summary>Read from a Participant Query Store (PQS) instead</summary>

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

</details>

<details>
<summary>When route B is refused</summary>

Route B depends on the publisher. If its participant has not vetted cadf-declaration 0.6.0,
Canton's routing refuses the check before submission, with `INVALID_PRESCRIBED_SYNCHRONIZER_ID`
(when the feed serves `synchronizer_id`) or `NO_SYNCHRONIZER_FOR_SUBMISSION`, whose cause says
some packages are not known to all informees, or with `PACKAGE_SELECTION_FAILED`: the feed cannot be
checked by disclosure, only the operator of the participant that lacks the package can change that, and `cadf validate --ledger --disclosure` reports the head as not
checked rather than as a setup error. It recognizes that reason by Canton's message text; a routing
refusal for any other reason is reported as a failed lookup. A checker whose own participant does not
vet 0.6.0 gets the same refusal, so vet it before checking. The check also confirms the
declaration's package only when the feed serves `template_id`; without it the validator fails the
package check, and route A is the way to check.

</details>

[VERIFY, "Check a declaration on Canton"](../spec/VERIFY.md#check-a-declaration-on-canton) has the exact requests.

## Detect a stale feed

A host that stops, or that shows you an old copy, serves nothing wrong: every item still verifies. Three checks
catch it, from the weakest:

| Check | Needs | Catches |
| --- | --- | --- |
| The age of the newest item | Your own expectation of the feed | A feed that stopped |
| `unserved` and `stale` in the sync's result | Nothing | Pages that leave out a snapshot the log lists |
| The head on Canton | A ledger fetcher | A host that serves an old log |

**Age.** Discovery may say how the feed publishes (`update_policy`) and the longest silence to expect (`max_interval`). Use
`as_of`, not `release.value_as_of`: a held value keeps its old instant while the feed is alive.

<!-- prelude
import type { FollowedFeed } from "@fairmint/cadf";
declare const feed: FollowedFeed;
declare function alertSomeone(message: string): void;
-->
```ts
const HOUR = 3_600_000; // this feed publishes once a day: allow two
const newest = Math.max(...feed.latest().map((i) => Date.parse(i.as_of)));
// With no item at all, `newest` is -Infinity: that alerts too.
if (Date.now() - newest > 48 * HOUR) alertSomeone("the feed has no new snapshot");
```

**What the pages leave out.** Alert on a non-empty `unserved`, and on a `stale` that stays for more than a few minutes. An
honest host leaves nothing out, and a few minutes of `stale` after a publication are normal.

<details>
<summary>How <code>recovered</code>, <code>unserved</code> and <code>stale</code> are decided</summary>

The log lists every snapshot, so a sync compares the snapshots it
received with the log. It takes a missing one from the archive, applies it, and lists it in
`recovered`; `unserved` holds the ids among them that the pages should have served, because they did
serve a newer snapshot. An honest host leaves none out, so alert on a non-empty `unserved`. What the archive cannot give yet is not forgotten: an item whose methodology cannot
be read is held pending and listed in `unserved`, and one whose archive cannot be read, or holds an
altered copy, is named in `blocked`, also when the pages served an altered copy of it. So is a held
item whose signature fails later, because discovery then lists other keys. Every sync tries again,
also when the pages have nothing new. An item whose signature is valid and whose own
bytes fail a check is as the publisher signed it: it counts in `rejected`, and is not read again.
While the snapshot left out is the newest one, a sync that receives nothing sets `stale`: the log whose
head it recorded lists more than the pages have served. That takes no request and no ledger.

</details>

**The head on Canton.** Only the ledger can say that the host serves the newest snapshot.

<details>
<summary>What the ledger check does on an idle sync, and what it costs</summary>

With a
`ledger` fetcher that reads archived declarations (`jsonApiDeclarationFetcher`,
`pqsDeclarationFetcher`), a sync that receives nothing looks up the newest head it recorded. While
that head is active, nothing newer exists, and the lookup is the only extra request. Once it is
archived, the sync reads the log, and sets `stale` when the host still serves the old head, or
lists snapshots its pages do not serve. Either way, a few minutes of `stale` after a publication are normal. A disclosure check
costs a transaction each time, so it is not made on idle syncs unless you pass `checkIdleHead: true`.

</details>

**Next:** [run the same checks from a scheduled job](cli.md#on-a-schedule), or read
[the signing keys a reader remembers](consuming-advanced.md#the-keys-a-reader-remembers).
