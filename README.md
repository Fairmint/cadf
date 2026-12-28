# CADF: Canton Asset Data Feed

[![npm](https://img.shields.io/npm/v/@fairmint/cadf)](https://www.npmjs.com/package/@fairmint/cadf)
[![CI](https://github.com/Fairmint/cadf/actions/workflows/node.yml/badge.svg)](https://github.com/Fairmint/cadf/actions/workflows/node.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**An open standard for publishing numbers about assets that anyone can check.** Holders, valuations, shares issued, tonnes
in a warehouse: the publisher signs every number and fixes each set on [Canton](https://www.canton.network/). A reader
verifies all of it without trusting the server it came from.

[Docs](docs/README.md) · [Demo](https://fairmint.github.io/cadf/) · [Specification](spec/SPEC.md) ·
[API reference](https://fairmint.github.io/cadf/api/) · [Changelog](CHANGELOG.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-it-works-dark.svg">
  <img alt="Your data stays private. The publisher applies its published rules, signs each number and serves the numbers in a feed over HTTPS. One hash of them goes into a contract on the Canton ledger. The reader downloads the feed and checks every number, optionally against the ledger." src="docs/images/how-it-works-light.svg">
</picture>

Readers see aggregates, never the records behind them. What a feed publishes, and about which kind of asset, is
configuration, not code.

## Try it

You need Node.js 22 or later, and nothing else. This publishes a test feed in memory, reads it and verifies every item:

```sh
npm install @fairmint/cadf
```

```js
// node try.mjs
import { followFeed } from "@fairmint/cadf";
import { createTestFeed } from "@fairmint/cadf/testing";

const testFeed = await createTestFeed({ snapshots: 3 });
const feed = followFeed(testFeed.baseUrl, { fetch: testFeed.fetch });
const { ok, items } = await feed.sync();

console.log(`${items.filter((i) => i.ok).length} items verified, nothing held back: ${ok}`);
console.table(feed.latest(), ["metric", "value", "unit", "as_of"]);
```

Or open the [demo](https://fairmint.github.io/cadf/) and change a number after it was signed. The check fails, and the
reader keeps the true value:

<a href="https://fairmint.github.io/cadf/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/demo-dark.png">
    <img alt="The demo after tampering: a red notice says 'Altered item rejected'. The server serves 600, the publisher signed 60, and the page still shows 60." src="docs/images/demo-light.png" width="720">
  </picture>
</a>

## Where to go

| You want to | Start with |
| --- | --- |
| **Understand it** in five minutes | [CADF in one page](docs/concepts.md) |
| **Read** a feed in JavaScript or TypeScript | [Read a feed](docs/consuming.md) |
| **Read** a feed from Python, SQL or a shell | [`cadf export`](docs/cli.md#cadf-export), then [load a warehouse](docs/data-platform-mapping.md) |
| **Publish** a feed about any kind of asset | [Run a publisher](docs/publishing.md) |
| **Operate** a feed | [Operate a feed](docs/operating.md), [Troubleshooting](docs/troubleshooting.md) |
| **Implement** CADF in another language | [Implement CADF](docs/implementing.md): the specification and its test vectors |

Working with a coding agent? Give it [`llms.txt`](llms.txt).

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

- `value` is a decimal string, never a float.
- A **point** (holders today) is never added up. A **flow** (shares issued) is added up once per period, with `sumFlow`
  ([why](docs/consuming.md#points-and-flows)).
- Save `feed.toJSON()` and pass it back as `state` to [go on where you stopped](docs/consuming.md#go-on-where-you-stopped).
- Verification shows that nobody changed a number, not that the number is right
  ([what it proves](docs/concepts.md#what-verification-proves-and-what-it-does-not)).

## Check a feed

```sh
npx @fairmint/cadf validate https://feed.example.com --since start
```

It checks a served feed against the whole specification and exits 0 when everything passes. `--ledger` also confirms it
on Canton ([every option](docs/cli.md#cadf-validate)).

## Publish a feed

`cadf serve` is a complete publisher: a durable store, the Canton anchor, the schedule and the web server in one process.
You bring a methodology file, which lists the metrics and their release rules, and a module that reads your data.
[The quickstart](docs/publishing.md#quickstart) runs an example without a ledger in a few minutes. To put the same parts
into a service of your own, see [Publish from your own code](docs/library.md).

## Modules

<details>
<summary>What each entry point of the package holds</summary>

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

</details>

## Repository

| Path | What |
| --- | --- |
| [`docs/`](docs/README.md) | The guides |
| [`spec/`](spec/) | The specification, how to check a feed, the JSON Schemas and the profiles |
| [`vectors/`](vectors/README.md) | Test vectors, for an implementation in any language |
| [`src/`](src/), [`examples/`](examples/README.md) | The SDK and the command, and runnable examples |
| [`daml/`](daml/README.md), [`daml-js/`](daml-js/) | The `CadfDeclaration` contract, and its JavaScript bindings |
| [`extensions/`](extensions/README.md) | The registry of metric keys outside the profiles |
| [`demo/`](demo/README.md), [`api-docs/`](api-docs/) | The demo site, and the build of the API reference |

## Status and releases

Everything is 0.x and may still change: pin the version you use, and see [`CHANGELOG.md`](CHANGELOG.md) for
changes. A feed keeps its id and its log across versions of the standard, and [SPEC 13](spec/SPEC.md#13-versions) says what a version
may change. The npm package is tagged `ts-v<version>` and carries npm provenance; the
Daml package is a [GitHub release](https://github.com/Fairmint/cadf/releases) tagged `daml-v<version>`, with its
SHA-256 in [`daml/README.md`](daml/README.md). [Compatibility](docs/compatibility.md) says which versions work together.

## Contributing

Contributions are welcome, and so are feeds about assets nobody has thought of yet. [`CONTRIBUTING.md`](CONTRIBUTING.md) has the setup,
the checks and how to propose a change to the standard; [`GOVERNANCE.md`](GOVERNANCE.md) says who approves one. Report security
issues privately, as [`SECURITY.md`](SECURITY.md) describes. This project follows a [code of conduct](CODE_OF_CONDUCT.md).

Licensed under the [Apache License 2.0](LICENSE).
