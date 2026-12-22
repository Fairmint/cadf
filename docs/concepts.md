# CADF in one page

For a reader who has never seen CADF. The rules are in the [specification](../spec/SPEC.md); this
page only explains them in plain words. To see a feed being checked, open the
[demo](https://fairmint.github.io/cadf/).

## The problem

A company, a fund or a registry publishes numbers about its assets: how many holders, what value,
how many shares were issued today. Others put those numbers in dashboards, reports and contracts.
With an ordinary API, a reader cannot tell whether a number was changed on the way, whether
yesterday's number was quietly replaced, or how the number is defined.

A Canton Asset Data Feed (CADF) is a format for publishing such numbers so that a reader can check
all three. Every number is signed. Every day's set of numbers is fixed by a declaration on Canton, a
ledger that many organizations share. The rules a number follows are published with it.

## The parts

```mermaid
flowchart LR
  sources["Sources<br/>(the publisher's own data)"] --> publisher["Publisher<br/>applies its published rules"]
  publisher --> items["Signed items<br/>and their Merkle root"]
  items -->|"items, archive, history log"| feed["Feed over HTTPS"]
  items -->|"root of the day,<br/>root of the history log"| canton["Declaration on Canton"]
  feed --> consumer["Consumer verifies"]
  canton -.->|"optional check on the ledger"| consumer
```

A **Merkle root** is one short hash computed from all items of a day. Change any item and the root
changes, so the root alone fixes the whole set, and a short proof shows that one item is in it.

## How one number travels

Say a registry publishes its number of holders.

1. **Source.** After the day ends (UTC), the publisher's software asks a source, such as the
   registry's database, for the number of holders at the end of that day: 12,345.
2. **Rules.** The publisher's methodology says what may be published. Here it rounds down to the
   nearest thousand, so 12,000 is released. On a day the rules release nothing new, the last
   released value is repeated.
3. **Item.** The value becomes an item: the number with its metric, its date, its rules and the
   hash of the methodology.
4. **Commitment.** The Merkle root of the day's items goes into a new declaration on Canton. The
   declaration also holds the root of the history log, which lists every day before it.
5. **Signature.** The publisher signs the item together with its place on Canton, then serves it in
   the feed.
6. **Verification.** A consumer downloads the item and checks the signature, the proof that the item
   is under the day's root, the day's entry in the history log, and the methodology. Only then does
   it use 12,000.

If the publisher finds a mistake later, it signs a new item that names the one it replaces. The old
item stays in the feed.

## What verification proves, and what it does not

[SPEC 16](../spec/SPEC.md#16-enforcement-boundary) has the full list, with who can check what.

| It proves | It does not prove |
| --- | --- |
| The item is as the holder of the publisher's signing key signed it | That the number is right. It comes from data the reader never sees |
| The item belongs to the day's set, and that set to the feed's history log | That the publisher computed the number the way its methodology says |
| Which methodology the item was published under | That limits based on private data, such as one contributor's share, were applied |
| The release rules that can be seen from outside were followed, over the days that were read. `cadf validate` checks this | That nothing is missing: a metric that was never released is absent, and a feed that stops is not a failed check |
| History was not rewritten since the last visit this consumer kept a record of | That history was not rewritten before its first visit |

Two more limits matter when you start:

- **Who is behind the address.** The publisher's name and keys come from the same web address as the
  feed. Decide yourself which address, party and key you trust, or start from the publisher's CNS
  name.
- **The ledger check is a separate step.** By default a consumer checks what the feed serves. That
  the declaration really is on Canton, signed by the publisher and active, takes a party on Canton
  ([consuming guide](consuming.md#what-verification-proves)).

## Glossary

One line each. The link leads to the definition that counts.

| Term | In short | Defined in |
| --- | --- | --- |
| Feed | One publisher's stream of items | [SPEC 2](../spec/SPEC.md#2-model) |
| Snapshot | A feed's items for one day. A correction is a new revision of it | [SPEC 2](../spec/SPEC.md#2-model) |
| Item | One number, for one metric, at one time. It never changes | [SPEC 3](../spec/SPEC.md#3-items) |
| Point | A level at the end of the day, such as holders. Never add points up | [SPEC 3.3](../spec/SPEC.md#33-points-and-flows) |
| Flow | An amount over a period, such as shares issued. Periods add up | [SPEC 3.3](../spec/SPEC.md#33-points-and-flows), [reading flows](../spec/SPEC.md#96-reading-flows) |
| Cutoff | The end of the snapshot's day in UTC. Later data belongs to the next day | [SPEC 3.3](../spec/SPEC.md#33-points-and-flows) |
| Held | Repeats the last released value, because nothing new was released | [SPEC 4.2](../spec/SPEC.md#42-held-values), [for flows](../spec/SPEC.md#44-flows) |
| Release rule | When a value may be published and how it is limited, such as quarterly or rounded down | [SPEC 4.3](../spec/SPEC.md#43-rule-names-in-privacysuppression) |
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
| PQS | Participant Query Store: a database copy of what a Canton node sees. Not part of the specification | [Consuming guide](consuming.md#what-verification-proves) |

Next: [read a feed](consuming.md), or [run a publisher](publishing.md).
