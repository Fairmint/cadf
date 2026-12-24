# Contributing to CADF

Thanks for helping. This repository holds both a standard and its reference SDK, so start with what you want to change:

| You want to change | Do this |
| --- | --- |
| The SDK, the command or the docs | Open a pull request |
| What the standard says is valid (`spec/`) | Open an issue first with the ["Spec or profile proposal"](https://github.com/Fairmint/cadf/issues/new/choose) template, so it is discussed before it is written ([Spec changes](#spec-changes)) |
| A profile, or a metric key of a profile | The same issue ([Profiles and extensions](#profiles-and-extensions)) |
| The registry, with a key under your own DNS name | Open a pull request; it needs no approval ([Profiles and extensions](#profiles-and-extensions)) |

Changes to the standard (the spec, profiles, vectors) are approved as [`GOVERNANCE.md`](GOVERNANCE.md)
says.

Security issues are never reported in public issues: see [`SECURITY.md`](SECURITY.md).

By contributing, you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE), as section 5 of the license says. Participation is covered by the
[code of conduct](CODE_OF_CONDUCT.md).

## Setup

You need [Bun](https://bun.sh) (the version in `package.json` `packageManager`) and Node.js 22 or
later.

```sh
bun install
bun run typecheck   # tsc over src, test, scripts and examples, and the browser-safe modules without Node types
bun run lint        # biome check (lint and format); `bun run format` fixes formatting
bun run test        # vitest
bun run build       # dist/
```

`test/live` runs the package against a real Canton ledger, and is skipped when there is none. To run
it, install Java 17 or later and `dpm` with the SDK version of `daml/daml.yaml`
([`daml/README.md`](daml/README.md#build-and-test)), then:

```sh
bun run test:ledger   # builds the DAR, starts a local sandbox, runs test/live and stops the sandbox
```

Run it after a change to what talks to a ledger; CI does
([`.github/workflows/ledger.yml`](.github/workflows/ledger.yml)). To run the tests again and again on a
sandbox you keep (`dpm sandbox --json-api-port 7575 --dar <the DAR>`), set
`CADF_TEST_LEDGER_URL=http://localhost:7575` and run `bunx vitest run test/live`.

The demo site has its own checks: `cd demo && bun install && bun run typecheck && bun run test &&
bun run build` (see [`demo/README.md`](demo/README.md)).

The API reference is built from the comments in `src/`: `cd api-docs && bun install && bun run build`, then
open `api-docs/dist/index.html`. The build fails on a `{@link}` that names nothing. It is a package of its own
because TypeDoc needs TypeScript 6. A merge to `main` publishes it with the demo site.

CI ([`.github/workflows/node.yml`](.github/workflows/node.yml)) runs all of these (the tests on
Node 22 and 24, and on Windows and macOS), checks the generated files, and installs the packed tarball into an empty project.

## Conventions

- **Names.** Wire and persisted JSON is `snake_case` (`item_id`, `value_as_of`), as the spec
  defines it. The library API is `camelCase` (options, adapters, results: `feedId`, `timeoutMs`).
  A TypeScript type that mirrors a document keeps the document's names.
- **Comments** explain why, not what.
- **Tests.** Every behaviour change has a test. The first example of the README and the publisher
  quickstart run (`test/quickstart.test.ts`), every link in the docs leads somewhere
  (`test/docs.test.ts`), and every TypeScript sample in `README.md` and `docs/` compiles
  (`test/doc-snippets.test.ts`); a sample that relies on values it does not define
  declares them in a hidden `<!-- prelude ... -->` comment just above the block.
- **Docs.** A guide opens with what most readers need, and puts the rest in a `<details>` block or on the page it belongs to. A
  new page of `docs/` goes in [`docs/README.md`](docs/README.md) and in [`llms.txt`](llms.txt); a test checks both. Examples are
  neutral: `example.com`, never a real company. The spec decides: link to a rule rather than restating it.
- **Public surface.** `test/__snapshots__/exports.test.ts.snap` pins what each entry point exports.
  A deliberate change updates it (`bunx vitest run test/exports.test.ts -u`) and the changelog.
  `src/internal/` is shared code and never a package export.
- **Changelog.** Add a line under an "Unreleased" heading at the top of
  [`CHANGELOG.md`](CHANGELOG.md). A breaking change says how to migrate.

## Generated files

Generated files are checked in, and CI fails when they are stale:

- `bun run spec`, after editing a schema, a profile or `spec/examples/methodology.json`, rewrites
  the files that embed them (`src/validate/spec.generated.ts`, `src/testing/methodology.generated.ts`),
  so the SDK never reads `spec/` from disk.
- `bun run vectors` rewrites `vectors/` and the signed examples in `spec/examples/`. The output is
  deterministic: salts and the test key come from fixed labels.
- `bun run daml-js`, after building a new DAR (`dpm build --all` in `daml/`), rewrites `daml-js/`.
  The daml workflow checks it.

A newly released `cadf-declaration` package is added to `DECLARATION_RELEASES` in
`src/internal/protocol.ts`, and nowhere else.

## The Daml contract

`daml/` builds on its own with `dpm` and the SDK version pinned in `daml/daml.yaml`: see
[`daml/README.md`](daml/README.md). CI ([`.github/workflows/daml.yml`](.github/workflows/daml.yml))
builds and tests it, checks that the DAR reproduces the released SHA-256 and package id, and that
`daml-js/` regenerates unchanged. A new version must be a smart contract upgrade of the last one.

## Profiles and extensions

A **profile** ([`spec/profiles/`](spec/profiles/)) fixes the metric keys, units, kinds, dimensions
and disclosure rules for one asset class (SPEC 11).

- To propose a new profile, copy [`spec/profiles/TEMPLATE.md`](spec/profiles/TEMPLATE.md) and a
  `profile.json` into `spec/profiles/<name>/`.
- To add a key to a profile, add it to that profile's page and `profile.json` as a new profile
  revision. The first new revision of any profile has a precondition: published items cite the old
  version forever, and `scripts/embed-spec.ts` embeds one version per profile, so a validator would
  stop checking them. Before or with it, keep each published version unchanged as
  `spec/profiles/<name>/versions/<version>.json` (`profile.json` stays the newest), and make
  `scripts/embed-spec.ts` and `bundledProfiles()` load them all.
- A published key never changes meaning. A new meaning is always a new key.
- Open the "Spec or profile proposal" issue first. Say who would publish the metric, and how it is
  computed and aggregated.

An **extension key** (`<dns-name>/<name>`, SPEC 3.2) needs no approval: a publisher uses a DNS
name it controls. Registering it here lets others find and reuse it. Open a pull request that adds
`extensions/<dns-name>/README.md`, with one row per key: the key, unit, kind (point or flow),
dimensions and a one-sentence definition. An extension that two publishers use, or that consumers
ask for, is a good candidate for a profile key; the extension key keeps its meaning.

For every key, profile or extension: the kind is `point` (a level at the cutoff) or `flow` (an
amount over the item's period), and the methodology entry that publishes the key states the same
kind (SPEC 3.3). A flow's name SHOULD be a past-participle event (`shares_issued`); a measurement
unit (`bytes`, `cc`, `usd`) goes only in the unit, never in a new key's name, and a point that
counts things MAY end in `_count`; keys registered before this rule (such as
`equity/valuation_usd`) keep their names. Before 1.0 a key MAY be retired in a minor version; from 1.0
it is deprecated first, with a sunset date, and retired at the sunset. A retired key's row is
removed, and the key is never used again.

## Spec changes

A change to the standard, clarifications included, adds a dated row to
[SPEC, "Changes to the standard"](spec/SPEC.md#17-changes-to-the-standard) and updates the text's
revision date in its header.

The spec is a 0.x draft. A change that makes a valid document invalid, or the reverse, is
breaking: say so in the proposal and in the changelog. Every normative change comes with schema,
vector and test updates in the same pull request, and `spec/VERIFY.md` stays in step with
`spec/SPEC.md`.

## Releases

Maintainers release; contributors do not need to do anything.

<details>
<summary>How a release is made: the npm package, the image and the DAR</summary>

- **npm package.** Every merge to `main` that changes what ships is a release
  ([`publish.yml`](.github/workflows/publish.yml)). The version is:
  - `package.json`'s, when it is newer than every `ts-v` tag. For a minor or major release, bump it in the pull
    request, with `PACKAGE_VERSION` in `src/internal/version.ts`, the versions the docs pin and the table in
    [`docs/compatibility.md`](docs/compatibility.md) (a test compares them), and move the changelog's "Unreleased"
    entries under it.
  - Otherwise the next patch after the newest tag, when `src/`, `daml-js/`, `spec/`, `vectors/`,
    `examples/publisher-service/`, `LICENSE`, `package.json` or `tsconfig.json` changed since that tag. The
    workflow sets the version in its own checkout only, so `package.json` on `main` keeps the last version a pull
    request chose.
  - Otherwise nothing: a merge of docs, the demo, tests, scripts or CI alone ships with the next release.

  The workflow runs the CI checks, publishes to npm through
  [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no token, with provenance), tags the commit
  `ts-v<version>` and creates a GitHub release from the changelog. Re-running it on a commit that has a `ts-v`
  tag publishes nothing. If a publish succeeded but its tag push failed, the next run picks the same version
  and npm refuses it: push the missing tag on the commit that published it. A check after the tag fails the
  run when the version is not publicly readable; then an `@fairmint` owner runs
  `npm access set status=public @fairmint/cadf` once.
- **Image.** After the npm release, a second job of the same workflow builds the
  [`Dockerfile`](Dockerfile) from the release's tag, checks it
  ([`scripts/check-image.sh`](scripts/check-image.sh)) and pushes `ghcr.io/fairmint/cadf:<version>` and
  `latest`. When it fails, npm is not affected: re-run the failed job, or let the next merge finish it. A
  change of the `Dockerfile` alone ships with the next release. GitHub creates the package private: after
  the first push, an owner of the organization makes it public once (the package's settings, "Change
  visibility").
- **DAR.** Bump `version` in `daml/daml.yaml`, record the new DAR's SHA-256 and package id under
  "Released DAR" in [`daml/README.md`](daml/README.md), merge, and push the tag `daml-v<version>`:
  CI attaches the DAR to the GitHub release.

</details>
