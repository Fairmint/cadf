# CADF: Canton Asset Data Feed

CADF is an open standard for publishing aggregate metrics about assets on Canton (shares
outstanding, holder counts, valuations and the like) so that anyone can check them. Each daily
snapshot is signed by the publisher and committed on Canton as the Merkle root of its items, in a
`CadfDeclaration` contract. Each declaration also carries the root of the feed's history log, which
holds every snapshot so far, so one active declaration per feed commits to its whole history.

A **publisher** serves its feed over plain HTTPS. A **consumer** reads it and verifies every item
without trusting the server: the Ed25519 signature, the item's inclusion in the snapshot root, and
the methodology and release rules it cites. Consumers see aggregates, not the records behind them.

This repository holds the specification, its JSON Schemas and test vectors, the `CadfDeclaration`
Daml contract, and `@fairmint/cadf`, the TypeScript SDK and `cadf` CLI. Apache-2.0.

## Consume a feed

```sh
npm install @fairmint/cadf
```

The package is restricted to the `@fairmint` npm organization for now (see [Releases](#releases)).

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

Set `BASE_URL` to a publisher's feed; to try the consumer without one, use the
[test feed](#test-your-integration). Save `feed.toJSON()` and pass it back as
`followFeed(url, { state })` to resume where the last sync stopped. Each `sync()` returns
`newlyEffective`, the items that became usable: forward those to a database or a queue. The consumer runs in Node.js 22+, browsers and workers.

A metric is a **point** (a level at the cutoff, never added) or a **flow** (an amount over the
item's period `[period_start, period_end)`). Read a flow by period with `flowPeriods(items)` and
`sumFlow(items, from, to)`, never by `as_of`: a held period repeats under a new item each day
([consuming](docs/consuming.md#points-and-flows)).

- [`docs/consuming.md`](docs/consuming.md): the consumer guide (reading an item, state, deadlines,
  checking on Canton).
- [`docs/data-platform-mapping.md`](docs/data-platform-mapping.md): CSV and JSONL sinks, and how
  items map to warehouse tables, keys, types and corrections.
- [Demo site](https://fairmint.github.io/cadf/): runs this consumer in your browser against a live
  feed, or any publisher's URL, and gives ready-to-run code for it.
- [`spec/VERIFY.md`](spec/VERIFY.md): how to verify a feed by hand, with plain HTTP and no SDK.

## Test your integration

`@fairmint/cadf/testing` publishes the spec's example feed in memory, with real signatures, and
serves it through a `fetch` that needs no port or network. It can also publish a correction or
serve a tampered item, so you can test how your code handles them:

```ts
import { followFeed } from "@fairmint/cadf";
import { createTestFeed } from "@fairmint/cadf/testing";

const testFeed = await createTestFeed({ days: 3 });
const feed = followFeed(testFeed.baseUrl, { fetch: testFeed.fetch });
await feed.sync(); // every item verifies
await testFeed.correct("2026-12-31", "example.com/companies_onboarded_count", "45");
const { newlyEffective } = await feed.sync(); // the correction
```

`createTestFeed({ listen: true })` serves it on a local port instead (Node.js 22.3+).

## Publish a feed

[`examples/publish-and-serve.ts`](examples/publish-and-serve.ts) is the whole loop in one runnable
file: a methodology, a metric source, a week of snapshots over the in-memory adapters, the feed
served on `node:http`, and the consumer reading it back. Start there. To run a feed for real, `cadf serve`
is a deployable publisher service (a Dockerfile, a durable store, the Canton anchor and the server,
configured from the environment): [`docs/publishing.md`](docs/publishing.md).

Which metrics a feed publishes, and their release rules, are configuration: a methodology file
(see [`spec/examples/methodology.json`](spec/examples/methodology.json)). Adding or retuning a
metric changes only that file. [`docs/operating.md`](docs/operating.md) explains how a feed runs
day to day: snapshots, held values, freezes, corrections and methodology changes.

### Serve a feed

`createFeedHandler` turns a `FeedHost` (one or several feeds under one base URL) into a Fetch API
handler that answers every route of the spec, with `ETag`s, `304`s and JSON errors:

<!-- prelude
import type { FeedHost } from "@fairmint/cadf/server";
declare const host: FeedHost;
-->
```ts
import { createFeedHandler } from "@fairmint/cadf/server";

export default { fetch: createFeedHandler(host, { basePath: "/cadf", cors: true }) };
```

Each feed's `FeedServerContext` names a `PublicFeedReader` over the snapshots the publisher stored
(`MemoryFeedReader.fromStore` for the in-memory store); the example shows a complete one.
`{ cors: true }` lets browser consumers on any origin read the feed. The routes, and how to call
each handler from your own framework, are in [`docs/operating.md`](docs/operating.md#routes).

### Write a metric source

A `MetricSource` computes metric values for the publisher. It states the `kinds` it computes, and
each request is one of them:

- a **point** (`kind: "point"`): the level at `request.cutoff`, the exclusive end of the value date
  (holders of record at the end of the day). The value echoes the cutoff.
- a **flow** (`kind: "flow"`): the amount over `request.period`, `[start, end)` on UTC midnights
  (shares issued during the period). The value echoes the period: `period_start` is its start and
  `cutoff` its end. Count only what happened inside the period, never a running total, so the
  amounts of adjacent periods add up ([SPEC 3.3](spec/SPEC.md#33-points-and-flows)).

The publisher refuses a value that does not echo its request, and a methodology that binds a
metric to a source of another kind.

<!-- prelude
declare function countHolders(site: string, cutoff: Date): Promise<string>;
declare function countIssued(from: Date, to: Date): Promise<string>;
-->
```ts
import {
  cutoffIso,
  dailySumSource,
  hashInput,
  type MetricSource,
  periodLabel,
  requiredParam,
} from "@fairmint/cadf/publisher";

// A point: the level at the cutoff.
export const holders: MetricSource = {
  kinds: ["point"],
  async compute(request) {
    if (request.kind !== "point") throw new Error("holders computes points");
    const site = String(requiredParam(request.params, "site", "holders"));
    const count = await countHolders(site, request.cutoff); // your query here
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(request.cutoff),
      value: count,
      input_hashes: [hashInput(`holders:${site}`, { count })],
    };
  },
};

// A flow: the amount over [start, end).
export const issued: MetricSource = {
  kinds: ["flow"],
  async compute(request) {
    if (request.kind !== "flow") throw new Error("issued computes flows");
    const { start, end } = request.period;
    const count = await countIssued(start, end); // issued_at >= start and issued_at < end
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(end),
      period_start: cutoffIso(start),
      value: count,
      input_hashes: [hashInput(`issuances@${periodLabel(request.period)}`, { count })],
    };
  },
};

// A flow summed from one amount per UTC day: adjacent periods add up by construction.
export const issuedDaily = dailySumSource(async (_metricKey, date) => {
  const from = new Date(`${date}T00:00:00Z`);
  return countIssued(from, new Date(from.getTime() + 86_400_000));
});
```

`@fairmint/cadf/publisher` has the parts most sources share:

- strict `source_params` readers (`onlyParams`, `requiredParam`, `enumParam`, `stringListParam`,
  `boundedIntParam`) that refuse unknown or malformed parameters;
- `hashInput`, `cutoffIso` and `periodLabel` for the evidence a reviewer checks; label a flow's
  inputs `<input>@<start>/<end>`;
- `dailySumSource`, a flow summed from daily amounts, and `fixtureSource`, a point from a function
  of the date, for tests and replays;
- `lazySource(kinds, load)`, to open a connection on first use;
- `SourceNotReadyError` (the inputs are not there yet: the job retries the day later) and
  `SourceInputMissingError` (they never will be: the run fails and alerts).

The example has a complete point source and flow source.

### Anchor on Canton

`CantonDeclarationLedger` (`@fairmint/cadf/canton`) anchors each snapshot as a `CadfDeclaration`
as the publisher party: the feed's first declaration is created, and each later one advances the
current one, so the feed keeps one active declaration over a log of every snapshot
([Operating, "History log"](docs/operating.md#history-log)). It takes the three Ledger JSON API v2
calls it makes as a structural type (`DeclarationLedgerApi`), so any client works and the package
depends on no Canton SDK. A retried run never creates a second declaration.

<!-- prelude
import type { DeclarationLedgerApi } from "@fairmint/cadf/canton";
declare const ledgerJsonApi: DeclarationLedgerApi;
declare const publisherParty: string;
-->
```ts
import { CantonDeclarationLedger } from "@fairmint/cadf/canton";

const ledger = new CantonDeclarationLedger({ api: ledgerJsonApi, publisherParty });
```

The client must forward the `transactionFormat` the submit passes, which asks for the
created-event blob, and the `packageIdSelectionPreference`, which picks the `cadf-declaration`
release that has the history log.

### Run the feed job

`runJob` (`@fairmint/cadf/runtime`) is the job a publisher schedules, daily after the cutoff and
as an hourly sweep. It publishes every missed day through yesterday, oldest first, stops at a day
whose inputs are not ready, sends the quarter-end preview, and runs at most one queued correction.

<!-- prelude
import type { Methodology, PublisherContext } from "@fairmint/cadf/publisher";
declare const methodology: Methodology;
declare const publisherContext: PublisherContext; // adapters and config, with config.feedStart
-->
```ts
import {
  effectiveMethodologyAt,
  logAlertSink,
  MemoryFreezeStore,
  methodologyWithHash,
  runJob,
} from "@fairmint/cadf/runtime";

const freezes = new MemoryFreezeStore();
const result = await runJob({
  methodology,
  effectiveMethodology: effectiveMethodologyAt(freezes, methodology),
  methodologyFor: methodologyWithHash(freezes, methodology),
  context: (m) => ({ ...publisherContext, methodology: m }),
  alerts: logAlertSink(console),
});
```

Runs of one feed must not overlap. Operator freezes, corrections and the store's concurrency
contract are in [`docs/operating.md`](docs/operating.md#the-job).

## Validate a feed

The `cadf validate` command checks a live feed against the spec: discovery, the newest page and a
walk from it, the Atom feed, the archives, the history log, the methodology, every item's signature
and inclusion proof, and the profile rules.
The report says, for each snapshot, whether it is anchored on Canton: anchored, not anchored, or
couldn't check (the `snapshots` member of `--json`; every snapshot is "couldn't check" without
`--ledger`). A snapshot confirmed through the active declaration's history log counts as anchored.

```sh
npx @fairmint/cadf validate <base-url> [--state <file>] [--ledger [--disclosure]] [--since <cursor>]
    [--date <YYYY-MM-DD>]... [--feed <feed_id>] [--profile <profile.json>]... [--max-pages <n>]
    [--json] [--verbose]
```

`<base-url>` is where the discovery document is served
(`<base-url>/.well-known/canton-asset-feed.json`). The exit code is 0 when every check passes, 1
when any fails, and 2 on a usage error or when the `--state` file cannot be written (the report is
printed first).

| Option | Effect |
| --- | --- |
| `--state <file>` | The log heads (size and root) seen on earlier runs. Each feed's log must extend every one, or the publisher rebuilt its history; the file is created if missing. A feed's head is added once its log, ledger and fork checks, the ledger and prefix check of each declaration looked up (with `--ledger`), every feed page walked (read, and its envelope discovery's), every archive and snapshot checked and the binding of every copy of an item the feed served whose own checks passed all passed (VERIFY "Check the log" step 4). An archive that cannot be read holds it back when it was asked for with `--date` or the log has an entry of its date; an item failing only its own checks, or a failure in another feed, does not. When discovery lists a feed or a key id twice (a consumer's `discover` refuses it), or with `--cns` its publisher is not the CNS entry's owner, no feed of that document records a head; a feed listed twice is checked as first listed. A feed with recorded heads that discovery no longer lists fails, and its heads are kept. The file is replaced through a temporary `<file>.tmp` and a rename, so a failed write (exit 2) keeps the saved heads. Use the same file on every scheduled run |
| `--since <cursor>` | Also walk the feed from this cursor to the end; `--since start` walks the whole history (SPEC 9.2) |
| `--date <YYYY-MM-DD>` | Also check this archive date (repeatable) |
| `--feed <feed_id>` | Only this feed of the discovery document |
| `--profile <file>` | An extra `profile.json` (repeatable) |
| `--max-pages <n>` | Page limit per walk (default 1000) |
| `--ledger` | Also check on Canton through the Ledger JSON API v2, reading as the publisher or an observer (VERIFY route A). In a feed with a log: the head is active with the log's root and size, no other active declaration forks the log, and each declaration's entry, the head's included, is in the head's log with its date and revision. In a feed that keeps every declaration active: each declaration |
| `--disclosure` | With `--ledger`: check as any party instead, by exercising `CadfDeclaration_Check` with the served blob as a disclosed contract (VERIFY route B). One transaction per head, or per declaration in a feed without a log; no fork check |
| `--json` | Print the report as JSON |
| `--verbose` | List passed checks too |

`--ledger` reads its configuration from the environment:

| Variable | Meaning |
| --- | --- |
| `CADF_LEDGER_JSON_API_URL` | Ledger JSON API v2 base URL (required) |
| `CADF_LEDGER_TOKEN` | A bearer token; or, instead: |
| `CADF_LEDGER_OAUTH_TOKEN_URL` | OAuth 2.0 token endpoint for the client-credentials grant |
| `CADF_LEDGER_OAUTH_CLIENT_ID`, `CADF_LEDGER_OAUTH_CLIENT_SECRET` | Required with the token URL |
| `CADF_LEDGER_OAUTH_AUDIENCE`, `CADF_LEDGER_OAUTH_SCOPE` | Optional token request parameters |
| `CADF_LEDGER_READ_AS` | Parties to read as, comma-separated, or `*` for any party; default the publisher party from discovery |
| `CADF_LEDGER_ACT_AS` | With `--disclosure` (required): the checking party, any party the token can act as |
| `CADF_LEDGER_USER_ID` | With `--disclosure`: the participant user to submit as, when the token names none |

Checking by disclosure (`--disclosure`):

- Any party on a participant connected to the declarations' synchronizer can check, provided that
  participant and the publisher's both vet cadf-declaration 0.5.0, the package the check runs.
- Each check is a transaction, and the publisher's participant sees which party checked.
- If the publisher's participant has not vetted 0.5.0, Canton refuses the check and the head (or
  each declaration) is reported as not checked.
- A disclosure check confirms only an active declaration: the publisher's participant refuses one
  of a declaration that was advanced. In a feed with a log that is the head, served in the log
  document; the head's log covers every earlier snapshot.
- The declaration's package is confirmed only when the feed serves `template_id`. A publisher
  turns that on with two settings: `PublisherConfig.serveDisclosureReference` writes the members
  into the archived object, and `ServingConfig.serveDisclosureReference` serves them. Set both:
  readers get only what the serving setting serves.

A publisher can validate its own feed on a schedule and keep the report, for example in GitHub
Actions (keep a `--state` file between runs, for example in a cache or an artifact, to catch a
rebuilt history):

```yaml
- uses: actions/setup-node@v7
  with:
    node-version: '24'
- run: npx --yes @fairmint/cadf@0.12.0 validate "$FEED_URL" --since start --json > cadf-report.json
  env:
    FEED_URL: https://feeds.example.com/cadf
```

## Modules

`@fairmint/cadf` is ESM only, runs on Node.js 22 or later, and depends only on
[`@noble/hashes`](https://github.com/paulmillr/noble-hashes) and
[`@noble/curves`](https://github.com/paulmillr/noble-curves). The modules marked browser-safe import
no Node built-in.

| Import | Contents |
| --- | --- |
| `@fairmint/cadf` | The consumer (same as `/consumer`) |
| `@fairmint/cadf/consumer` | Read and verify a feed: `followFeed`, and the parts it is built from (`discover`, `pollFeed`, `verifyItem`, `verifyArchive`, `ItemStore`, `syncFeed`); series helpers, `flowPeriods` and `sumFlow` for flows. Browser-safe |
| `@fairmint/cadf/sinks` | `csvFileSink` and `jsonlFileSink`: append verified items to a file, skipping ones already written. Their `ItemSink` interface and the row formats are in the consumer. Node.js |
| `@fairmint/cadf/testing` | `createTestFeed`: an example feed served in memory, for testing a consumer offline. Browser-safe (its optional local server needs Node.js) |
| `@fairmint/cadf/core` | RFC 8785 canonical JSON, the salted RFC 6962 Merkle tree, the history log's leaves and consistency proofs, Ed25519 item signing, key ids and the document types. Browser-safe |
| `@fairmint/cadf/publisher` | The methodology, the adapter interfaces, the snapshot run (`runSnapshot`, `runThrough`, `runCorrection`), in-memory adapters, and the metric-source kit |
| `@fairmint/cadf/rules` | The release-rule engine: schedules, lag, rounding, never decrease, holdout, max share, minimum contributors, freeze |
| `@fairmint/cadf/server` | The public routes (SPEC 9): `createFeedHandler`, the router and each handler, for one or several feeds under one base URL |
| `@fairmint/cadf/canton` | `CantonDeclarationLedger`: anchors each snapshot as a `CadfDeclaration` through any Ledger JSON API v2 client |
| `@fairmint/cadf/runtime` | The feed job (`runJob`), `AlertSink` and `logAlertSink`, operator freezes, and the correction-request check |
| `@fairmint/cadf/validate` | The document schemas, the item, snapshot, log and declaration checks, the ledger fetchers and `validateFeed` |
| `@fairmint/cadf/daml-js` | The `cadf-declaration` DAR's Daml JS bindings (CommonJS), for tools that read contracts through `@daml/types` (optional peer dependencies) |
| `@fairmint/cadf/spec/*`, `@fairmint/cadf/vectors/*` | The spec files and test vectors as shipped, for example `@fairmint/cadf/spec/examples/methodology.json` |

On Node.js 22.3 or later, `core` uses the native `node:crypto` for SHA-256 and Ed25519 once it
passes a known-answer test, and `@noble` otherwise (browsers, FIPS mode). The results are
byte-identical.

## Repository

| Path | What |
| --- | --- |
| [`spec/SPEC.md`](spec/SPEC.md) | The specification (0.x draft) |
| [`spec/VERIFY.md`](spec/VERIFY.md) | How anyone checks an item, a snapshot, a declaration and the release rules |
| [`spec/schema/`](spec/schema/) | JSON Schema 2020-12: item, feed page, discovery, archive, log, methodology, profile. Each `$id` resolves on the demo site, under `https://fairmint.github.io/cadf/schema/0.3/` |
| [`spec/examples/`](spec/examples/), [`vectors/`](vectors/) | Example documents and test vectors (canonical JSON, Merkle tree, snapshot, correction, history log, flow checks) |
| [`spec/profiles/`](spec/profiles/) | Profiles (`equity`, draft) and the profile template |
| [`docs/`](docs/) | Guides for consuming, loading into a warehouse, publishing and operating a feed (informative) |
| [`src/`](src/), [`examples/`](examples/) | The `@fairmint/cadf` SDK and CLI, and runnable examples |
| [`daml/`](daml/), [`daml-js/`](daml-js/) | The `CadfDeclaration` contract with its tests, and its generated JS bindings |
| [`demo/`](demo/README.md) | The [demo site](https://fairmint.github.io/cadf/) |

## Releases

| Artifact | Where | Tags |
| --- | --- | --- |
| `@fairmint/cadf` | [npm](https://www.npmjs.com/package/@fairmint/cadf), changes in [`CHANGELOG.md`](CHANGELOG.md) | `ts-v<version>` |
| `cadf-declaration` DAR | [GitHub releases](https://github.com/Fairmint/cadf/releases), SHA-256 and package id in [`daml/README.md`](daml/README.md) | `daml-v<version>` |

Both are 0.x: a minor version may break compatibility, and the changelog lists every break with
its migration.

Every merge to `main` that changes what ships publishes a release.
[`.github/workflows/publish.yml`](.github/workflows/publish.yml) runs the same checks as CI, publishes
to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no token), and tags
the commit `ts-v<version>`. Which version:

- `package.json`'s version, when it is newer than every `ts-v` tag. Bump it in the pull request for a
  minor or major release, and move the CHANGELOG notes under it.
- Otherwise the next patch after the newest tag, when `src/`, `daml-js/`, `spec/`, `vectors/`,
  `LICENSE`, `package.json` or `tsconfig.json` changed since that tag. The workflow sets the version
  in its own checkout only, so `package.json` on `main` keeps the last version a pull request chose.
- Otherwise nothing: a merge of docs, the demo site, tests, scripts or CI alone ships with the next
  release.

Re-running the workflow on a commit that already has a `ts-v` tag publishes nothing. If a publish
succeeded but its tag push failed, the next run picks the same version and npm refuses it: push the
missing tag on the commit that published it.

The package is restricted (private to the `@fairmint` npm organization) for now; installing it needs
an npm token with read access to `@fairmint`. npm adds provenance only for a public package published
from a public repository, so releases carry none until both are made public.

## Contributing

Contributions are welcome: see [`CONTRIBUTING.md`](CONTRIBUTING.md) for setup, checks and how to
propose spec or profile changes, and [`GOVERNANCE.md`](GOVERNANCE.md) for who approves changes to
the standard. Report security issues privately, as
[`SECURITY.md`](SECURITY.md) describes. This project follows a
[code of conduct](CODE_OF_CONDUCT.md).

Licensed under the [Apache License 2.0](LICENSE).
