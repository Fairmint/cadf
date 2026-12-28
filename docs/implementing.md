# Implement CADF in another language

[Docs](README.md) › Implement CADF

The specification is enough to write a reader or a publisher in any language, and the test vectors tell you when it is right. CADF is
a draft standard. Ignore the members you do not know, and let a value you do not know fail only the entry that holds it
([SPEC 13](../spec/SPEC.md#13-versions)). New to it? Read [CADF in one page](concepts.md) first.

| File | What it says |
| --- | --- |
| [`spec/SPEC.md`](../spec/SPEC.md) | The rules: what a publisher serves and signs, and what it puts on Canton |
| [`spec/VERIFY.md`](../spec/VERIFY.md) | How to check a feed step by step, with plain HTTP and no SDK |
| [`spec/schema/`](../spec/schema/) | A JSON Schema for each document. Each `$id` resolves on the [demo site](https://fairmint.github.io/cadf/) |
| [`spec/examples/`](../spec/examples/) | One example of each document, as served |
| [`spec/profiles/`](../spec/profiles/) | Shared vocabularies of metrics, usually for one asset class: [`equity-aggregate`](../spec/profiles/equity-aggregate/README.md), [`market`](../spec/profiles/market/README.md), and a [template](../spec/profiles/TEMPLATE.md) for yours |
| [`vectors/`](../vectors/README.md) | Test vectors: inputs, and the results a correct implementation gives |

## The documents a feed serves

```mermaid
flowchart TD
  discovery["Discovery<br/>/.well-known/canton-asset-feed.json<br/>feeds, signing keys"] --> feed["Feed pages<br/>the items, newest snapshots"]
  discovery --> archive["Archive<br/>every item of a snapshot"]
  discovery --> log["History log<br/>every snapshot of the feed"]
  feed --> methodology["Methodology<br/>metrics and release rules"]
  log -.-> head["Declaration on Canton<br/>the feed's one active contract"]
```

Start at discovery and follow the URLs it gives; never build one yourself. Examples:
[discovery](../spec/examples/discovery.json), [feed page](../spec/examples/feed.json), [item](../spec/examples/item.json),
[flow item](../spec/examples/item-flow.json), [archive](../spec/examples/archive.json), [log](../spec/examples/log.json),
[methodology](../spec/examples/methodology.json).

## Write an implementation

1. Canonical JSON, hashes and the Merkle tree: [SPEC 1](../spec/SPEC.md#1-conventions) and [5](../spec/SPEC.md#5-commitment). Check with
   `canonical-json.json` and `merkle.json`.
2. One item: [VERIFY, "Check an item"](../spec/VERIFY.md#check-an-item). Check with `snapshot.json`, `items.json` and
   `ml-dsa-65.json`.
3. A snapshot and the log: [VERIFY, "Check a snapshot"](../spec/VERIFY.md#check-a-snapshot) and ["Check the log"](../spec/VERIFY.md#check-the-log).
   Check with `correction.json` and `log.json`.
4. Reading flows: [SPEC 9.6](../spec/SPEC.md#96-reading-flows). Check with `series.json`, which also has withdrawals.
5. Optional: [the declaration on Canton](../spec/VERIFY.md#check-a-declaration-on-canton).

To compare with the reference implementation, run `npx @fairmint/cadf validate <base-url> --since start --json` on the same feed.

To propose a change, see [Contributing](../CONTRIBUTING.md#spec-changes) and [Governance](../GOVERNANCE.md).
