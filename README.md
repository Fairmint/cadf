# CADF: Canton Asset Data Feed

[![npm](https://img.shields.io/npm/v/@fairmint/cadf)](https://www.npmjs.com/package/@fairmint/cadf)
[![CI](https://github.com/Fairmint/cadf/actions/workflows/node.yml/badge.svg)](https://github.com/Fairmint/cadf/actions/workflows/node.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

CADF is an open standard for publishing numbers about assets (holders, valuations, shares issued,
tonnes in a warehouse) so that anyone can check them. The publisher signs every number and commits
each day's set on [Canton](https://www.canton.network/). A reader verifies all of it without
trusting the server it came from.

```text
your data ──> publisher ──> signed items ──────> feed over HTTPS ───────> consumer verifies
                  │                                                          ▲
                  └───────> root of each day ──> contract on Canton ─ ─ ─ ─ ─┘  (optional check)
```

Readers see aggregates, never the records behind them. What a feed publishes, for which kind of
asset and how often, is configuration: a methodology file and a profile, not code.

This repository holds the [specification](spec/SPEC.md) with its JSON Schemas and test vectors, the
`CadfDeclaration` Daml contract, and `@fairmint/cadf`: the TypeScript SDK and the `cadf` command.

## Try it

You need Node.js 22 or later, and nothing else: this publishes a test feed in memory, reads it and
verifies every item.

```sh
npm install @fairmint/cadf
```

```js
// node try.mjs
import { followFeed } from "@fairmint/cadf";
import { createTestFeed } from "@fairmint/cadf/testing";

const testFeed = await createTestFeed({ days: 3 });
const feed = followFeed(testFeed.baseUrl, { fetch: testFeed.fetch });
const { ok, items } = await feed.sync();

console.log(`${items.filter((i) => i.ok).length} items verified, nothing held back: ${ok}`);
console.table(feed.latest().map(({ metric, value, unit, as_of }) => ({ metric, value, unit, as_of })));
```

Or open the [demo](https://fairmint.github.io/cadf/). It does the same in your browser on a synthetic feed,
and lets you tamper with an item to see the check fail. It also reads any publisher's feed by its URL.

## Where to go

| You want to | Start with |
| --- | --- |
| Understand it in five minutes | [CADF in one page](docs/concepts.md), with a glossary |
| Read a feed in JavaScript or TypeScript | [Read a feed](#read-a-feed), then [the consumer guide](docs/consuming.md) |
| Read a feed from Python, SQL or a shell | [`cadf export`](docs/cli.md#cadf-export), then [loading a warehouse](docs/data-platform-mapping.md) |
| Check a feed | [`cadf validate`](#check-a-feed) |
| Publish a feed | [Run a publisher](docs/publishing.md): a quickstart, then your own data |
| Publish about another kind of asset | [Publish your own asset class](docs/publishing.md#publish-your-own-asset-class) |
| Build a publisher into your own service | [Publish from your own code](docs/library.md) |
| Look up a function or a type | [API reference](https://fairmint.github.io/cadf/api/), one page per entry point |
| Operate a feed: corrections, freezes, errors | [Operating a feed](docs/operating.md) |
| Implement CADF in another language | [SPEC](spec/SPEC.md), [VERIFY](spec/VERIFY.md) and the [test vectors](vectors/README.md) |
| Know which versions work together | [Compatibility](docs/compatibility.md) |

## Read a feed

```js
import { followFeed } from "@fairmint/cadf";

// feedId may be left out when the publisher serves one feed.
const feed = followFeed("https://feed.example.com", { feedId: "example-equity" });
// One sync reads at most 1,000 pages: repeat until complete.
let result = await feed.sync();
while (!result.complete) result = await feed.sync();

// The newest verified value of each metric. An item that failed a check is never here.
for (const i of feed.latest()) console.log(i.metric, i.value, i.unit, i.as_of);
// Nothing is dropped silently: ok is false when items are held back, and blocked says why.
if (!result.ok) console.error(result.blocked);
```

- **Go on later.** Save `feed.toJSON()` and pass it back as `followFeed(url, { state })`. Each `sync()` returns
  `newlyEffective`, the items that became usable: forward those to a database or a queue.
- **Points and flows.** A metric is a **point** (a level at the end of the day, never added up) or a **flow**
  (an amount over the item's period). Read a flow with `flowPeriods(items)` and `sumFlow(items, from, to)`,
  never by `as_of`: a held period repeats under a new item each day
  ([more](docs/consuming.md#points-and-flows)).
- **Test your handling.** The test feed above can also publish a correction (`correct`) or serve an altered
  item (`tamper`), so your tests cover both ([more](docs/consuming.md#testing-your-integration)).
- **Know what it proves.** Verification shows that nobody changed the numbers, not that they are
  right ([more](docs/concepts.md#what-verification-proves-and-what-it-does-not)).

The consumer runs in Node.js, browsers and workers. To verify a feed by hand, with plain HTTP and no SDK, see
[`spec/VERIFY.md`](spec/VERIFY.md).

## Check a feed

```sh
npx @fairmint/cadf validate https://feed.example.com --since start
```

It checks a served feed against the whole specification and exits 0 when everything passes. `--ledger`
also confirms it on Canton. [The command reference](docs/cli.md) has every option, the exit
codes and a scheduled GitHub Actions job.

## Publish a feed

`cadf serve` is a publisher service: a durable store, the Canton anchor, the daily job and the web server in one
process. You bring a methodology file, which lists the metrics and their release rules, and a module that computes
the values from your data. [The quickstart](docs/publishing.md#quickstart) runs an example without a ledger in a
few minutes.

To put the same parts into a service of your own, start from
[`examples/publish-and-serve.ts`](examples/publish-and-serve.ts), the whole loop in one file, and
[Publish from your own code](docs/library.md).

## Modules

`@fairmint/cadf` is ESM only, runs on Node.js 22 or later, and has three dependencies:
[`@noble/hashes`](https://github.com/paulmillr/noble-hashes),
[`@noble/curves`](https://github.com/paulmillr/noble-curves) and
[`@noble/post-quantum`](https://github.com/paulmillr/noble-post-quantum). The modules marked browser-safe
import no Node.js built-in.

| Import | Contents |
| --- | --- |
| `@fairmint/cadf` | The consumer (same as `/consumer`) |
| `@fairmint/cadf/consumer` | Read and verify a feed: `followFeed`, and the parts it is built from (`discover`, `pollFeed`, `verifyItem`, `verifyArchive`, `ItemStore`, `syncFeed`); series helpers, `flowPeriods` and `sumFlow` for flows. Browser-safe |
| `@fairmint/cadf/sinks` | `csvFileSink` and `jsonlFileSink`: append verified items to a file, skipping ones already written. Their `ItemSink` interface and the row formats are in the consumer. Node.js |
| `@fairmint/cadf/testing` | `createTestFeed`: an example feed served in memory, for testing a consumer offline; `storeContract` and `archiveContract`, the cases a store or an archive of your own must pass. Browser-safe (the optional local server needs Node.js) |
| `@fairmint/cadf/core` | RFC 8785 canonical JSON, the salted RFC 6962 Merkle tree, the history log's leaves and consistency proofs, item signing (Ed25519 and ML-DSA-65), key ids and the document types. Browser-safe |
| `@fairmint/cadf/publisher` | The methodology, the adapter interfaces, the snapshot run (`runSnapshot`, `runThrough`, `runCorrection`), in-memory adapters, error codes, and the metric-source kit |
| `@fairmint/cadf/rules` | The release-rule engine: schedules, lag, rounding, never decrease, holdout, max share, minimum contributors, freeze |
| `@fairmint/cadf/server` | The public routes (SPEC 9): `createFeedHandler`, the router and each handler, for one or several feeds under one base URL |
| `@fairmint/cadf/canton` | `CantonDeclarationLedger`: anchors each snapshot as a `CadfDeclaration` through any Ledger JSON API v2 client; `jsonApiLedger` is one |
| `@fairmint/cadf/runtime` | The feed job (`runJob`), `AlertSink` and `logAlertSink`, operator freezes and the correction queue |
| `@fairmint/cadf/service` | `startService`: the service `cadf serve` runs, and `startFeeds` for several feeds, with parts you can replace, and its file store and archive. Node.js |
| `@fairmint/cadf/validate` | The document schemas, the item, snapshot, log and declaration checks, the ledger fetchers and `validateFeed` |
| `@fairmint/cadf/daml-js` | The `cadf-declaration` DAR's Daml JS bindings (CommonJS), for tools that read contracts through `@daml/types` (optional peer dependencies) |
| `@fairmint/cadf/spec/*`, `@fairmint/cadf/vectors/*` | The spec files and test vectors as shipped, for example `@fairmint/cadf/spec/examples/methodology.json` |

`core` uses Node.js's own cryptography for SHA-256 and Ed25519 where it passes a known-answer test (22.3 and
later), and `@noble` elsewhere (browsers, FIPS mode); the results are byte-identical. ML-DSA-65 always
runs in `@noble/post-quantum`.

## Repository

| Path | What |
| --- | --- |
| [`spec/`](spec/) | The [specification](spec/SPEC.md) (0.x draft), [how to check a feed](spec/VERIFY.md), the [JSON Schemas](spec/schema/), [examples](spec/examples/) and [profiles](spec/profiles/). Each schema's `$id` resolves on the demo site, under `https://fairmint.github.io/cadf/schema/0.3/` |
| [`vectors/`](vectors/) | Test vectors, for an implementation in any language ([what each file holds](vectors/README.md)) |
| [`docs/`](docs/) | The guides (informative) |
| [`src/`](src/), [`examples/`](examples/) | The SDK and the command, and runnable examples |
| [`daml/`](daml/), [`daml-js/`](daml-js/) | The `CadfDeclaration` contract with its tests, and its generated JavaScript bindings |
| [`extensions/`](extensions/) | The registry of metric keys outside the profiles |
| [`demo/`](demo/README.md), [`api-docs/`](api-docs/) | The [demo site](https://fairmint.github.io/cadf/), and the build of the [API reference](https://fairmint.github.io/cadf/api/) on it |

## Status and releases

Everything is 0.x: a minor version may break compatibility, and [`CHANGELOG.md`](CHANGELOG.md) lists every break with
its migration. Pin the minor version. The npm package is tagged `ts-v<version>` and carries npm provenance; the
Daml package is a [GitHub release](https://github.com/Fairmint/cadf/releases) tagged `daml-v<version>`, with its
SHA-256 in [`daml/README.md`](daml/README.md).

## Contributing

Contributions are welcome, and so are feeds about assets we have not thought of. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for setup, checks and how to propose a change to the
standard, and [`GOVERNANCE.md`](GOVERNANCE.md) for who approves one. Report security issues privately, as
[`SECURITY.md`](SECURITY.md) describes. This project follows a [code of conduct](CODE_OF_CONDUCT.md).

Licensed under the [Apache License 2.0](LICENSE).
