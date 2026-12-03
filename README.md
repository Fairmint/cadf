# CADF: Canton Asset Data Feed

An open standard for publishing signed, Canton-anchored aggregate metrics about assets on Canton,
and its reference tooling. Apache-2.0.

| Path | What |
| --- | --- |
| [`spec/SPEC.md`](spec/SPEC.md) | The specification (0.x draft) |
| [`spec/VERIFY.md`](spec/VERIFY.md) | How anyone checks an item, a snapshot, a declaration and the release rules |
| [`spec/schema/`](spec/schema/) | JSON Schema 2020-12: item, feed page, discovery, archive, methodology, profile |
| [`spec/examples/`](spec/examples/) | Example documents, validated by the tests |
| [`spec/profiles/`](spec/profiles/) | Profiles (`equity`, draft) and the profile template |
| [`vectors/`](vectors/) | Test vectors for canonical JSON, the Merkle tree, a snapshot and a correction |
| [`src/`](src/) | `@fairmint/cadf`, the TypeScript library and the `cadf` CLI (below) |
| [`daml/`](daml/) | `CadfDeclaration`, the contract that anchors each feed snapshot on the ledger, with its Daml Script tests |

## Releases

| Artifact | Where | Tags |
| --- | --- | --- |
| TypeScript package `@fairmint/cadf` | [npm](https://www.npmjs.com/package/@fairmint/cadf) | `ts-v<version>` |
| `cadf-declaration` DAR | [GitHub releases](https://github.com/Fairmint/cadf/releases), SHA-256 and package id under "Released DAR" in [`daml/README.md`](daml/README.md) | `daml-v<version>` |

## TypeScript package

`@fairmint/cadf` has no runtime dependencies: it imports only Node's standard library and runs on
Node 22 or later. It is ESM only.

```sh
npm install @fairmint/cadf
```

| Import | Contents |
| --- | --- |
| `@fairmint/cadf/core` | RFC 8785 canonical JSON, salted RFC 6962 Merkle tree, Ed25519 item signing, the document types |
| `@fairmint/cadf/rules` | The release-rule engine: schedules, lag, rounding, never decrease, holdout, max share, minimum contributors, freeze |
| `@fairmint/cadf/publisher` | Methodology type and hash, adapter interfaces, the seven-step run (`runSnapshot`, `runThrough`, `runCorrection`) and in-memory adapters |
| `@fairmint/cadf/validate` | A small JSON Schema validator, the document schemas and `validateFeed` |
| `@fairmint/cadf` | All of the above |
| `@fairmint/cadf/spec/*`, `@fairmint/cadf/vectors/*` | The spec files and test vectors as shipped, for example `@fairmint/cadf/spec/examples/methodology.json` |

```ts
import { commitItems, signItem, stampAnchor, verifyItemAnchor } from "@fairmint/cadf/core";
```

Which metrics a feed publishes, and their release rules, are configuration: a methodology file (see
[`spec/examples/methodology.json`](spec/examples/methodology.json)). Adding, removing or retuning a
metric changes only that file; a new kind of input needs at most a new `MetricSource` registered under
its `source_key`.

### Validate a feed

```sh
npx @fairmint/cadf validate <base-url> [--ledger] [--since <cursor>] [--date <YYYY-MM-DD>]...
    [--feed <feed_id>] [--profile <profile.json>]... [--max-pages <n>] [--json] [--verbose]
```

Installed, the command is `cadf validate`. `<base-url>` is the base the discovery document is served
under (`<base-url>/.well-known/canton-asset-feed.json`). The validator checks the discovery document,
the newest feed page and a walk from its `next`, the Atom feed, the archive dates the items name, the
methodology, every item's signature and inclusion proof, and the profile rules. Exit code 0 when every
check passes, 1 when any fails, 2 on a usage error.

| Option | Effect |
| --- | --- |
| `--since <cursor>` | Also walk the feed from this cursor to the end; `--since start` walks the whole history (SPEC 9.2) |
| `--date <YYYY-MM-DD>` | Also check this archive date (repeatable) |
| `--feed <feed_id>` | Only this feed of the discovery document |
| `--profile <file>` | An extra `profile.json` (repeatable) |
| `--max-pages <n>` | Page limit per walk (default 1000) |
| `--ledger` | Also check each declaration on Canton through the Ledger JSON API v2 (SPEC 6, VERIFY "Check a declaration on Canton") |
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

Only the publisher and the declaration's observers can read a declaration, so the token must act as
one of them.

A publisher can run the validator against its own feed on a schedule and keep the report, for example
in GitHub Actions:

```yaml
- uses: actions/setup-node@v7
  with:
    node-version: '24'
- run: npx --yes @fairmint/cadf@0.1.0 validate "$FEED_URL" --since start --json > cadf-report.json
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

CI ([`.github/workflows/node.yml`](.github/workflows/node.yml)) runs all of the above, checks that the
npm tarball holds the build and installs into an empty project, and runs the tests and a CLI smoke
test on Node 22 and 24.

The Daml package builds on its own: see [`daml/README.md`](daml/README.md) (`dpm build --all` and
`dpm test` with the SDK version pinned in `daml/daml.yaml`). CI
([`.github/workflows/daml.yml`](.github/workflows/daml.yml)) builds, tests, and checks that the DAR
reproduces the released SHA-256 and package id.

## Releasing

### npm package

Bump `version` in `package.json` in a pull request. When it merges,
[`.github/workflows/publish.yml`](.github/workflows/publish.yml) runs the same checks as CI, publishes
the new version to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no
token), and tags the commit `ts-v<version>`. A push to `main` whose version is already on npm
publishes nothing, and fails if that version has no `ts-v<version>` tag: push the missing tag on the
commit that published it.

npm can attach a trusted publisher only to a package that already exists, so the first release is a
one-time manual step for an npm member of the `@fairmint` organization with publish rights:

1. From a clean checkout of `main`: `bun install --frozen-lockfile`, then `npm publish --access public`
   (`prepack` rebuilds `dist/`). Do not pass `--provenance`: npm generates provenance only from CI.
2. Tag that commit: `git tag -a ts-v0.1.0 -m "@fairmint/cadf 0.1.0" && git push origin ts-v0.1.0`.
3. On npmjs.com, in the package settings under Trusted publishing, add GitHub Actions with repository
   `Fairmint/cadf` and workflow `publish.yml`. Then, under Publishing access, require two-factor
   authentication and disallow tokens.

Until step 1 is done, the publish workflow reports that the package is not on npm and does nothing.

### DAR

Bump `version` in `daml/daml.yaml`, record the new DAR's SHA-256 and package id under "Released DAR" in
[`daml/README.md`](daml/README.md), merge, and push the tag `daml-v<version>`: CI attaches the DAR to
the GitHub release.
