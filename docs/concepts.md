# CADF in one page

[Docs](README.md) › CADF in one page

A publisher (a company, a fund, a registry) puts numbers about its assets online: how many holders, what
value, how much was issued. Others use them in dashboards, reports and contracts. With an ordinary API
they cannot tell whether a number was changed on the way, whether an old one was quietly replaced, or how it is
defined.

A **Canton Asset Data Feed (CADF)** makes all three checkable. Every number is signed. Every set of numbers is
fixed by a contract on Canton, a ledger many organizations share. The rules the numbers follow are
published with them.

To see it work, open the [demo](https://fairmint.github.io/cadf/) and tamper with a number.

## The parts

```mermaid
flowchart LR
  sources["Your data"] --> publisher["Publisher<br/>applies its published rules"]
  publisher --> items["Signed items"]
  items -->|"items, archive,<br/>history log"| feed["Feed over HTTPS"]
  items -->|"one hash for<br/>the whole set"| canton["Declaration on Canton"]
  feed --> consumer["Reader verifies"]
  canton -.->|"optional check<br/>on the ledger"| consumer
```

The hash is a **Merkle root**, computed from all items of a snapshot. Change any item and the root changes, so the
root alone fixes the whole set. A short proof shows that one item is in it.

## How one number travels

Say a registry publishes its number of holders.

```mermaid
sequenceDiagram
  participant S as Registry's database
  participant P as Publisher
  participant C as Canton
  participant R as Reader
  P->>S: How many holders at midnight UTC?
  S-->>P: 12,345
  Note over P: The methodology says: round down<br/>to the nearest thousand, so 12,000
  P->>C: Declaration with the root of the snapshot's items
  C-->>P: Recorded
  Note over P: Signs the item with its place on Canton
  P->>R: Item, proof, history log and methodology
  Note over R: Checks them all, then uses 12,000
```

- **When?** Whenever the publisher likes: every minute, once a quarter, or only when something changes.
- **Nothing new for a metric?** The last released value is repeated and marked as such, or the metric is left out.
- **A mistake?** The publisher signs a new item that names the one it replaces. The old one stays in the feed.
- **Only aggregates leave the publisher.** The records behind a number are never in the feed.

## Two kinds of number

| | Point | Flow |
| --- | --- | --- |
| Is | A level at one moment | An amount over a period |
| For example | Holders at midnight | Shares issued during June |
| Adding them up | Means nothing | Works, once per period |

## What verification proves, and what it does not

| It proves | It does not prove |
| --- | --- |
| The item is as the holder of the publisher's signing key signed it | That the number is right. It comes from data the reader never sees |
| The item belongs to its snapshot, and the snapshot to the feed's history log | That the publisher computed the number the way its methodology says |
| Which methodology the item was published under | That limits based on private data, such as one contributor's share, were applied |
| The release rules that can be seen from outside were followed, over the snapshots that were read. `cadf validate` checks this | That nothing is missing: a metric that was never released is absent, and a feed that stops is not a failed check |
| History was not rewritten since the last visit this reader kept a record of | That history was not rewritten before its first visit |

Two more limits matter when you start:

- **Who is behind the address.** The publisher's name and keys come from the same web address as the feed. Decide
  yourself which address, party and key you trust ([how](trust.md#know-whose-feed-it-is)).
- **The ledger check is a separate step.** By default a reader checks what the feed serves. Confirming the
  declaration on Canton takes a party there ([how](trust.md#confirm-it-on-canton)).

[SPEC 16](../spec/SPEC.md#16-enforcement-boundary) has the full list, with who can check what.

## Glossary

The link leads to the definition that counts.

| Term | In short | Defined in |
| --- | --- | --- |
| Feed | One publisher's stream of items | [SPEC 2](../spec/SPEC.md#2-model) |
| Snapshot | A feed's items for one instant. A correction is a new revision of it | [SPEC 2](../spec/SPEC.md#2-model) |
| Item | One number, for one metric, at one time. It never changes | [SPEC 3](../spec/SPEC.md#3-items) |
| Point | A level at one instant, such as holders. Never add points up | [SPEC 3.3](../spec/SPEC.md#33-points-and-flows) |
| Flow | An amount over a period, such as shares issued. Periods add up | [SPEC 3.3](../spec/SPEC.md#33-points-and-flows), [reading flows](../spec/SPEC.md#96-reading-flows) |
| `as_of` | The instant a snapshot describes. It holds everything before that instant, and nothing at or after it | [SPEC 3.1](../spec/SPEC.md#31-snapshots-and-time) |
| Held | Repeats the last released value, because nothing new was released | [SPEC 4.2](../spec/SPEC.md#42-held-values) |
| Release rule | When a value may be published and how it is limited, such as once a quarter or rounded down. Optional | [SPEC 4.3](../spec/SPEC.md#43-release-rules) |
| Methodology | The publisher's file of metrics, sources and release rules | [SPEC 10](../spec/SPEC.md#10-methodology) |
| Profile | A shared vocabulary of metrics for one kind of asset, such as equity | [SPEC 11](../spec/SPEC.md#11-profiles) |
| Extension key | A publisher's own metric name, under a domain name it controls | [SPEC 3.2](../spec/SPEC.md#32-metric-keys-and-extensions) |
| Declaration | The contract on Canton that fixes a snapshot | [SPEC 6](../spec/SPEC.md#6-declaration-and-anchor) |
| Head | A feed's newest declaration, the only active one. Its log covers all earlier ones | [SPEC 2](../spec/SPEC.md#2-model) |
| History log | The list of a feed's snapshots, which only grows | [SPEC 5.7](../spec/SPEC.md#57-history-log) |
| Observer | A party the publisher lets see its declarations on Canton | [SPEC 6](../spec/SPEC.md#6-declaration-and-anchor) |
| Disclosure | How a party that is not an observer checks the head on Canton: with a copy of the contract that the feed serves | [VERIFY, route B](../spec/VERIFY.md#route-b-without-being-an-observer-through-explicit-disclosure) |
| DAR | The file a Daml package, the code of a Canton contract, is shipped in | [SPEC 15](../spec/SPEC.md#15-reference-contract) |
| Vetting | A Canton node's approval of a package. Without it, the node takes no part in that package's contracts | [SPEC 15](../spec/SPEC.md#15-reference-contract) |
| CNS | Canton Name Service: readable names for Canton parties | [SPEC 9.1](../spec/SPEC.md#91-discovery) |
| PQS | Participant Query Store: a database copy of what a Canton node sees. Not part of the specification | [Confirm it on Canton](trust.md#confirm-it-on-canton) |

**Next:** [read a feed](consuming.md) or [run a publisher](publishing.md).
