# CADF: Canton Asset Data Feed

An open standard for publishing signed, Canton-anchored aggregate metrics about assets on Canton,
and its reference tooling. Apache-2.0.

| Path | What |
| --- | --- |
| [`spec/SPEC.md`](spec/SPEC.md) | The specification (0.x draft) |
| [`spec/VERIFY.md`](spec/VERIFY.md) | How anyone checks an item, a snapshot, a declaration and the release rules |
| [`docs/operating.md`](docs/operating.md) | Operating a feed: routes, snapshots and held values, the job, freezes, corrections and methodology changes (informative) |
| [`docs/consuming.md`](docs/consuming.md) | Consuming a feed: discovery, polling with a cursor, verifying items and archives, deduplication (informative) |
| [`spec/schema/`](spec/schema/) | JSON Schema 2020-12: item, feed page, discovery, archive, methodology, profile |
| [`spec/examples/`](spec/examples/) | Example documents, validated by the tests |
| [`spec/profiles/`](spec/profiles/) | Profiles (`equity`, draft) and the profile template |
| [`vectors/`](vectors/) | Test vectors for canonical JSON, the Merkle tree, a snapshot and a correction |
| [`src/`](src/) | `@fairmint/cadf`, the TypeScript library and the `cadf` CLI (below); changes in [`CHANGELOG.md`](CHANGELOG.md) |
| [`daml/`](daml/) | `CadfDeclaration`, the contract that anchors each feed snapshot on the ledger, with its Daml Script tests |
| [`daml-js/`](daml-js/) | Its Daml JS bindings (generated), shipped as `@fairmint/cadf/daml-js` |
| [`demo/`](demo/) | The public demo site: what a consumer does to pull, verify and store a feed, run live in the browser (below) |

## Releases

| Artifact | Where | Tags |
| --- | --- | --- |
| TypeScript package `@fairmint/cadf` | [npm](https://www.npmjs.com/package/@fairmint/cadf) | `ts-v<version>` |
| `cadf-declaration` DAR | [GitHub releases](https://github.com/Fairmint/cadf/releases), SHA-256 and package id under "Released DAR" in [`daml/README.md`](daml/README.md) | `daml-v<version>` |

## TypeScript package

`@fairmint/cadf` runs on Node 22 or later. Its only runtime dependencies are
[`@noble/hashes`](https://github.com/paulmillr/noble-hashes) and
[`@noble/curves`](https://github.com/paulmillr/noble-curves) (SHA-256 and Ed25519, pinned exactly), so
`core` and `consumer` also run in a browser. On Node 22.3 or later, `core` uses the native `node:crypto` instead
(reached through `process.getBuiltinModule`, not an import, and only after it passes a known-answer
test, so a runtime whose `node:crypto` refuses Ed25519, such as Node in FIPS mode, keeps `@noble`), with
byte-identical results; on Node 22.0 to 22.2 it uses `@noble`; the other modules use Node's standard library. It is ESM only, except the generated Daml JS bindings (`@fairmint/cadf/daml-js`). For now it is published as a restricted package: installing it needs
read access to the `@fairmint` npm organization (see "Releasing").

```sh
npm install @fairmint/cadf
```

| Import | Contents |
| --- | --- |
| `@fairmint/cadf` | `core`, `rules`, `publisher` and `validate` together |
| `@fairmint/cadf/core` | RFC 8785 canonical JSON, salted RFC 6962 Merkle tree, Ed25519 item signing, key ids, the document types. Browser-safe |
| `@fairmint/cadf/consumer` | Read and verify a feed anywhere, a browser included: `discover`, `pollFeed` with a stored cursor and `ETag`, `verifyItem`, `verifyArchive`, the deduplicating `ItemStore`, and `syncFeed` for all of it ([`docs/consuming.md`](docs/consuming.md)). Browser-safe |
| `@fairmint/cadf/rules` | The release-rule engine: schedules, lag, rounding, never decrease, holdout, max share, minimum contributors, freeze |
| `@fairmint/cadf/publisher` | Methodology type and hash, adapter interfaces, the seven-step run (`runSnapshot`, `runThrough`, `runCorrection`), in-memory adapters and a kit for writing metric sources (strict `source_params` readers, `lazySource`, `SourceNotReadyError`, `SourceInputMissingError`) |
| `@fairmint/cadf/validate` | A small JSON Schema validator, the document schemas, the item and snapshot checks (`itemSignatureErrors`, `snapshotRootErrors`, ...) and `validateFeed` |
| `@fairmint/cadf/server` | The public routes (SPEC 9) as framework-free handlers that return `Response`s, for one or several feeds under one base URL: discovery, paged feed with cursors, Atom, archive, methodology and keys, with strong `ETag`s and `304`; the `PublicFeedReader` interface and `MemoryFeedReader` |
| `@fairmint/cadf/canton` | `CantonDeclarationLedger`: the publisher's `LedgerClient` on Canton, creating `CadfDeclaration` contracts through any Ledger JSON API v2 client, idempotent by command id |
| `@fairmint/cadf/testing` | `createTestFeed`: the spec's example feed, published and served in memory, for testing a consumer offline, with corrections and tampered items on request. Browser-safe (its optional local server needs Node.js) |
| `@fairmint/cadf/runtime` | The feed job (`runJob`: catch-up of missed days, the quarter-end preview, one queued correction), the `AlertSink` it reports to, operator freezes over a `FreezeStore`, and the correction-request check |
| `@fairmint/cadf/daml-js` | The `cadf-declaration` DAR's Daml JS bindings (CommonJS, from `dpm codegen-js`): importing it registers `Cadf.Declaration:CadfDeclaration` with `@daml/types`, for tools that read contracts through it, such as Canton Ops. It needs `@daml/types` and `@mojotech/json-type-validation`, optional peer dependencies, so it shares the consumer's template registry |
| `@fairmint/cadf/spec/*`, `@fairmint/cadf/vectors/*` | The spec files and test vectors as shipped, for example `@fairmint/cadf/spec/examples/methodology.json` |

```ts
import { commitItems, signItem, stampAnchor, verifyItemAnchor } from "@fairmint/cadf/core";
```

Which metrics a feed publishes, and their release rules, are configuration: a methodology file (see
[`spec/examples/methodology.json`](spec/examples/methodology.json)). Adding, removing or retuning a
metric changes only that file; a new kind of input needs at most a new `MetricSource` registered under
its `source_key`.

### Serve a feed

[`examples/publish-and-serve.ts`](examples/publish-and-serve.ts) is the whole loop in one runnable
file: a methodology, a metric source, a week of snapshots over the in-memory adapters, the feed served
on `node:http` and read back by the consumer.

`@fairmint/cadf/server` holds no storage and no web framework. A host implements `PublicFeedReader`
over the snapshots its publisher stored (`MemoryFeedReader.fromStore` does it for `MemoryStore`),
builds a `FeedServerContext` per feed, and routes each request to a handler. A handler returns a
complete `Response`, or throws `FeedHttpError` (`status` 400, 404 or 503, a stable `code` and a safe
`message`) for the host to map to its own error response.

One base URL serves one or several feeds (a `FeedHost`; a single context is a host of one feed).
Discovery, methodology versions and keys are publisher-wide, at the base URL; each feed's pages, Atom
feed and archive are under `/<feed_id>/`:

| Route | Handler |
| --- | --- |
| `/.well-known/canton-asset-feed.json` | `discoveryResponse(host, ifNoneMatch)`: every feed |
| `/methodology/<name>` | `methodologyResponse(host, name, ifNoneMatch)` |
| `/keys/<key_id>` | `keyResponse(host, keyId, ifNoneMatch)` |
| `/<feed_id>/feed.json` | `feedJsonResponse(host, feedId, { since, limit }, ifNoneMatch)` |
| `/<feed_id>/feed.atom` | `feedAtomResponse(host, feedId, { since, limit }, ifNoneMatch)` |
| `/<feed_id>/archive/<date>` | `archiveResponse(host, feedId, date, ifNoneMatch)` |

```ts
import {
  activeKeyFor,
  bundledMethodologyFrom,
  type FeedHost,
  type FeedServerContext,
  feedJsonResponse,
  feedUrls,
  MemoryFeedReader,
} from "@fairmint/cadf/server";

const context: FeedServerContext = {
  config, // ServingConfig: network, publisher, title, mode, configured keys, page size
  bundled: bundledMethodologyFrom(methodology),
  reader: MemoryFeedReader.fromStore(store, methodology.feed_id),
  archive: null, // or an ArchiveReader over the publisher's archive
  activeKey: async () => activeKeyFor(methodology.feed_id, await signer.publicKey()),
  baseUrl: "https://feed.example",
  feedStart: "2027-01-01",
  now: () => new Date(),
};
const host: FeedHost = { feeds: [context /*, another feed's context */] };
const response = await feedJsonResponse(host, "example-equity", { since: "start" }, ifNoneMatch);
// The publisher's methodology_url: feedUrls("https://feed.example", feedId).methodology
```

A feed-scoped handler answers 404 `feed_not_found` for a feed the host does not serve. The feeds of
a host share the base URL, network, publisher, observers and declaration package id, and the feed ids
`keys` and `methodology` are reserved; otherwise the handlers answer 503 `host_misconfigured`. The
host checks request syntax before calling a handler: an archive date is a calendar date
(`isCalendarDate`), `since` is at most 512 `[A-Za-z0-9_-]` characters, and `limit` is from 1 to
`MAX_PAGE_SIZE` (the feed handlers also refuse any other `limit` with 400 `invalid_limit`). `limit` and
the configured page size bound `since` pages only: the newest page always holds the whole newest snapshot.
Signing key ids follow the SPEC 7 convention (`signingKeyIdFor` in
`@fairmint/cadf/core`).

### Consume a feed

`@fairmint/cadf/consumer` imports no Node built-in, so it runs in a browser as well as in Node
([`docs/consuming.md`](docs/consuming.md)). It takes every feed URL from the discovery document:

```ts
import { discover, ItemStore, selectFeed, syncFeed } from "@fairmint/cadf/consumer";

const discovery = await discover("https://feed.example");
const feed = selectFeed(discovery, "example-equity");
const store = new ItemStore();
const { state, items } = await syncFeed({ discovery, feed, store, state: null });
// Store `state` and `store.toJSON()`; pass them back on the next sync.
const current = store.effective(); // verified, deduplicated, corrections applied
```

To test an integration without a live feed, `@fairmint/cadf/testing` publishes and serves one in
memory:

```ts
import { followFeed } from "@fairmint/cadf";
import { createTestFeed } from "@fairmint/cadf/testing";

const testFeed = await createTestFeed({ days: 3 });
const feed = followFeed(testFeed.baseUrl, { fetch: testFeed.fetch });
await feed.sync(); // every item verifies
await testFeed.correct("2026-12-31", "example.com/companies_onboarded_count", "45");
const { newlyEffective } = await feed.sync(); // the correction
```

### Demo site

[`demo/`](demo/README.md) is a public site that runs this consumer in the browser against a live feed
(DevNet by default, or any publisher's base URL), charts each verified metric, shows every step and
HTTP request on demand (it checks what the publisher serves, not the ledger), and gives a complete Node.js consumer script
([`demo/examples/cadf-consumer.mjs`](demo/examples/cadf-consumer.mjs)).
It builds from `src/` and deploys to GitHub Pages from `main`
([`.github/workflows/pages.yml`](.github/workflows/pages.yml)).

### Write a metric source

A `MetricSource` turns one day's inputs into a metric value. `@fairmint/cadf/publisher` has the parts
most sources share: strict readers for `source_params` (`onlyParams`, `requiredParam`, `enumParam`,
`stringListParam`, `boundedIntParam`) that refuse unknown or malformed parameters, `hashInput` and
`cutoffIso` for the evidence, and `lazySource` to open a connection on first use. Two errors tell the
job what a failure means:

- `SourceNotReadyError`: the day's inputs are not there yet. The job stops at that day and the next
  sweep retries it. Check for it with `SourceNotReadyError.is(error)`, which also recognizes one thrown
  by another copy of the package.
- `SourceInputMissingError`: the inputs will never be there. The run fails and alerts.

Extend either for a source's own cases.

The publisher quickstart, [`examples/publish-and-serve.ts`](examples/publish-and-serve.ts), has a
complete source in about 15 lines.

### Anchor on Canton

`@fairmint/cadf/canton` is the publisher's `LedgerClient` on Canton. `CantonDeclarationLedger` creates
one `CadfDeclaration` per snapshot, by package name (`CADF_DECLARATION_TEMPLATE_ID`), as the
publisher party. It takes the three Ledger JSON API v2 calls it makes as a structural type
(`DeclarationLedgerApi`), so any client that offers them works and the package depends on no Canton
SDK. The submit passes a `transactionFormat` that asks for the created-event blob; a client must
forward it (the endpoint's default format omits the blob). Before every submit it looks for an active declaration with the same arguments created by the
same command id, so a retried run never creates a second declaration.

```ts
import { CantonDeclarationLedger } from "@fairmint/cadf/canton";

const ledger = new CantonDeclarationLedger({ api: ledgerJsonApi, publisherParty });
```

### Run the feed job

`@fairmint/cadf/runtime` is the job a publisher schedules (daily after the cutoff, and an hourly
sweep). `runJob` publishes every missed day through yesterday, oldest first, stops at a day whose
inputs are not ready, sends the restricted preview of the next quarter-start release, and then runs at
most one queued correction. The publisher supplies its stores and an `AlertSink`; nothing in the job
names a metric.

Operator freezes hold a series, or every metric with a tag, at its last released value. They are
versioned records in a `FreezeStore` (`MemoryFreezeStore` is the in-memory one), and
`effectiveMethodologyAt` applies the freezes in force at a snapshot's cutoff on top of the methodology
file, under a new methodology name and hash. `checkCorrectionRequest` checks a person's correction
request before a store records it. [`docs/operating.md`](docs/operating.md) explains how these fit
together when running a feed.

```ts
import { effectiveMethodologyAt, MemoryFreezeStore, runJob } from "@fairmint/cadf/runtime";

const freezes = new MemoryFreezeStore();
const result = await runJob(
  {
    methodology,
    effectiveMethodology: effectiveMethodologyAt(freezes, methodology),
    context: (m) => ({ ...publisherContext, methodology: m }),
    store,
    feedStart: "2027-01-01",
    alerts,
  },
  "sweep",
  new Date(),
);
```

### Validate a feed

```sh
npx @fairmint/cadf validate <base-url> [--ledger [--disclosure]] [--since <cursor>] [--date <YYYY-MM-DD>]...
    [--feed <feed_id>] [--profile <profile.json>]... [--max-pages <n>] [--json] [--verbose]
```

Installed, the command is `cadf validate`. `<base-url>` is the base the discovery document is served
under (`<base-url>/.well-known/canton-asset-feed.json`). The validator checks the discovery document
and, for each feed it lists (at the URLs it gives), the newest feed page and a walk from its `next`, the Atom feed, the archive dates the items name, the
methodology, every item's signature and inclusion proof, and the profile rules. Exit code 0 when every
check passes, 1 when any fails, 2 on a usage error.

| Option | Effect |
| --- | --- |
| `--since <cursor>` | Also walk the feed from this cursor to the end; `--since start` walks the whole history (SPEC 9.2) |
| `--date <YYYY-MM-DD>` | Also check this archive date (repeatable) |
| `--feed <feed_id>` | Only this feed of the discovery document |
| `--profile <file>` | An extra `profile.json` (repeatable) |
| `--max-pages <n>` | Page limit per walk (default 1000) |
| `--ledger` | Also check each declaration on Canton through the Ledger JSON API v2 (SPEC 6, VERIFY "Check a declaration on Canton"), reading it as the publisher or an observer |
| `--disclosure` | With `--ledger`: check each declaration as any party instead, by exercising `CadfDeclaration_Check` with the served blob as a disclosed contract (VERIFY route B). One transaction per declaration |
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

Without `--disclosure`, only the publisher and the declaration's observers can read a declaration, so
the token must read as one of them. With it, any party on a participant connected to the
declarations' synchronizer can check them, provided that participant and the publisher's vet
cadf-declaration 0.2.0; each check exercises the choice of that released package, pinned by package id
(`CADF_CHECK_PACKAGES`, sent as the command's package preference), is a transaction, and the
publisher's participant sees which party checked. A publisher whose participant has not vetted 0.2.0
cannot be checked this way: Canton's routing refuses the check, and each declaration is reported as not
checked when the refusal gives that reason (a text match; VERIFY route B, outcome 3), and the package is confirmed only when the archive
serves `template_id`, which a publisher turns on with `serve_disclosure_reference` /
`serveDisclosureReference` once its readers run a release newer than 0.5.0 (SPEC 9.4).

A publisher can run the validator against its own feed on a schedule and keep the report, for example
in GitHub Actions:

```yaml
- uses: actions/setup-node@v7
  with:
    node-version: '24'
- run: npx --yes @fairmint/cadf@0.3.0 validate "$FEED_URL" --since start --json > cadf-report.json
  env:
    FEED_URL: https://feeds.example.com/cadf
```

## Development

The TypeScript package lives at the repository root. Use [Bun](https://bun.sh) (the version in
`package.json` `packageManager`) and Node 22 or later.

```sh
bun install
bun run typecheck   # tsc over src, test and scripts
bun run test        # vitest
bun run lint        # biome check (lint and format)
bun run build       # dist/
```

Generated files are checked in, and CI fails when they are stale:

- `bun run spec` after editing a schema or a profile rewrites `src/validate/spec.generated.ts`, the
  schemas and profiles embedded as data so the validator never reads `spec/` from disk.
- `bun run vectors` rewrites `vectors/` and the signed examples built from them (`item`, `feed`,
  `archive` and `discovery` in `spec/examples/`). The output is deterministic: salts and the
  test key come from fixed labels, and Ed25519 signatures are deterministic.
- `bun run daml-js` after a new DAR (`dpm build --all` in `daml/` first; it needs `dpm`) rewrites
  `daml-js/` from `dpm codegen-js`, with the `@daml.js/*` packages it requires copied under
  `daml-js/deps/`. The daml workflow checks it.

CI ([`.github/workflows/node.yml`](.github/workflows/node.yml)) runs all of the above, checks that the
npm tarball holds the build and installs into an empty project, and runs the tests and a CLI smoke
test on Node 22 and 24.

The Daml package builds on its own: see [`daml/README.md`](daml/README.md) (`dpm build --all` and
`dpm test` with the SDK version pinned in `daml/daml.yaml`). CI
([`.github/workflows/daml.yml`](.github/workflows/daml.yml)) builds, tests, and checks that the DAR
reproduces the released SHA-256 and package id, and that `daml-js/` regenerates unchanged.

## Releasing

### npm package

Bump `version` in `package.json` in a pull request. When it merges,
[`.github/workflows/publish.yml`](.github/workflows/publish.yml) runs the same checks as CI, publishes
the new version to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no
token), and tags the commit `ts-v<version>`. A push to `main` whose version is already on npm
publishes nothing, and fails if that version has no `ts-v<version>` tag: push the missing tag on the
commit that published it.

The package is restricted (private to the `@fairmint` npm organization) for now; installing it needs
an npm token with read access to `@fairmint`. npm adds provenance only for a public package published
from a public repository, so releases carry none until both are made public.

npm can attach a trusted publisher only to a package that already exists, so an npm member of the
`@fairmint` organization does a one-time setup before the first release merges (the trusted publisher
must publish within 2 days of being added). With npm 11.15 or later and `npm login` (with 2FA):

```bash
npx setup-npm-trusted-publish @fairmint/cadf --access restricted --registry https://registry.npmjs.org --github.repo Fairmint/cadf --github.file publish.yml --mfa publish
npm trust list @fairmint/cadf
```

This publishes an empty `0.0.0` placeholder, adds `publish.yml` as the trusted publisher, and refuses
token publishes. The first real release, `0.1.0`, then publishes from CI.

### DAR

Bump `version` in `daml/daml.yaml`, record the new DAR's SHA-256 and package id under "Released DAR" in
[`daml/README.md`](daml/README.md), merge, and push the tag `daml-v<version>`: CI attaches the DAR to
the GitHub release.
