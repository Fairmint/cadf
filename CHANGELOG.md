# Changelog

Changes to the `@fairmint/cadf` npm package. The Daml package (`cadf-declaration`) is versioned
separately: see [`daml/README.md`](daml/README.md).

Merges to `main` publish releases. A pull request that bumps `version` in `package.json` releases
that version and moves the notes under "Unreleased" to a heading for it. Any other merge that
changes what ships releases the next patch, and its notes stay under "Unreleased" until the next
bump; a merge of docs, the demo or tests alone releases nothing. The
`ts-v<version>` tag on a merge commit says which version shipped it.

## Unreleased

## 0.14.1

- `CantonDeclarationLedger.advanceDeclaration` accepts only a canonical history size (`"2"`, not
  `"02"`, `"2.0"` or `"2e0"`). The choice creates the canonical string, so another spelling passed
  the check, consumed the head and then failed to find the successor it had just created.
- The head check reports a previous declaration that is still active (a feed has one active
  declaration) when the fetcher cannot list active declarations; a fetcher that can reports it
  through the fork check, once.
- SPEC 5.6 names no default mode: root mode no longer says "This is the default." A publisher
  chooses root or full mode; what is valid is unchanged. `docs/publishing.md` says the same of
  `CADF_MODE`: unset, the reference service publishes in root mode, as its own setting.

## 0.14.0

- Adds ML-DSA-65 (FIPS 204, post-quantum) as a second signature algorithm beside Ed25519: `alg` is
  `ed25519` or `ml-dsa-65` on item signatures and published keys (SPEC 7, new vector
  `vectors/ml-dsa-65.json`). Items signed with Ed25519, the leaf hash and the declaration contract
  are unchanged, and `spec_version` stays `0.3`.
- A signature whose `alg` is not its published key's fails.
- `core` exports `mlDsa65SeedSigner`, `mlDsa65PublicKeyFromSeed`, `mlDsa65Verify`,
  `mlDsa65RawFromSpki`, `verifySignature`, `SIGNATURE_ALGORITHMS`, `SignatureAlgorithm`,
  `isSignatureAlgorithm` and `ALGORITHM_SIZES`. `signingKeyIdFor` and `activeKeyFor` take the
  algorithm as an optional last argument (default `ed25519`) and refuse a key of another size.
- The publisher service reads `CADF_SIGNING_ALG`, and `createTestFeed` takes `signingAlg`.
- New dependency `@noble/post-quantum` 0.8.0; `@noble/curves` and `@noble/hashes` move to 2.5.0.

Migrating: a reader on 0.13 or earlier refuses a discovery document that lists an `ml-dsa-65` key.
Discovery lists the keys of every feed under its base URL, so upgrade the readers of all of them,
Ed25519 feeds included, before the first one publishes such a key. In code, `Signer.alg`,
`SigningKey.alg` and `ItemSignature.alg` widen to `SignatureAlgorithm`, and an `ActiveKey` built by
hand needs `alg`.

## 0.13.0

- Pins cadf-declaration 0.6.0 (`b5cf3630…`), which replaces 0.5.0 and is not a smart contract
  upgrade of it; `DECLARATION_RELEASES` lists only 0.6.0. Advances send only the new snapshot
  (`CadfDeclaration_Advance` with `snapshot`); observer changes use
  `CadfDeclaration_RemoveObservers`, then `CadfDeclaration_AddObservers`.
  `CadfDeclaration_Extend` and `CadfDeclaration_ChangeObservers` are gone.
- Keep-active is removed: every feed keeps exactly one active declaration, its head, over a history
  log. `PublisherConfig.history`, `ServingConfig.history`, `HistoryMode` and
  `Store.anchoredSnapshots` are removed, and the publisher no longer moves pre-log declarations
  into a log. Discovery `history` is always `log`, and `log_url` is required.
- Declarations carry `revision` (`DeclarationArgs.revision`, a decimal string) and always carry
  `history`; the validator compares `revision` with the snapshot's.
- The validator and consumer enforce one active declaration per feed: any active declaration other
  than the head fails, an earlier one of the head's log included. Every archive snapshot must carry
  `log_index`, `history`, `log_proof` and `consistency_proof` (null only at `log_index` 0), and
  `ArchiveSnapshot` / `ArchiveDeclaration` type them as required. `buildArchive` takes a required
  `logMembers` (`logMembersFinder`, now exported), and the archive route answers 503
  `log_unavailable` for a published snapshot the log does not hold.
- As the 0.6.0 contract does, the publisher refuses an observer configured twice and the ledger
  client refuses the publisher as an observer.
- `CantonDeclarationLedger.archiveDeclaration` archives under the package that created the
  declaration, so declarations of a retired release that is not an upgrade can be archived while
  that package is still vetted.
- SPEC 7 states algorithm agility: every signature and key names its `alg`, and a declaration names
  its key by id only, so a later algorithm (such as ML-DSA) arrives by key rotation without a new
  contract. `spec_version` stays `0.3`.
- The package is now public on npm (`publishConfig.access` is `public`); installing it needs no token.
- `runJob` finishes a daily snapshot decided but not anchored under the methodology it was decided
  with (`methodologyFor`), instead of failing every sweep once the freezes changed. A changed
  methodology file is recovered only if the host's `methodologyFor` resolves earlier files; no
  methodology found fails the run, naming the hash.

Migrating: a feed on 0.5.0 cannot advance under 0.6.0. Archive its 0.5.0 declarations
(`archiveDeclaration`), unvet 0.5.0, then start the feed again under 0.6.0 with an empty store from a
date after every date 0.5.0 anchored or archived, including one it did not finish publishing
(command ids and archive keys are per date); the feed id can stay. Readers drop the heads, items
and read cursor they kept from the old log, and reset or segregate sums taken from it
([Operating](docs/operating.md#retiring-a-release-that-is-not-an-upgrade)).

## 0.12.0

The first release with release notes; notes for later releases start here. `@fairmint/cadf`
contains:

- The Canton Asset Data Feed (CADF) specification, spec version 0.3 (`spec/SPEC.md`,
  `spec/VERIFY.md`), its JSON schemas, profiles, examples and test vectors.
- The validator and the `cadf` CLI (`@fairmint/cadf/validate`), which checks a feed from its public
  routes and, with ledger access or through explicit disclosure, its declarations on Canton.
- The publisher library (`@fairmint/cadf/publisher`, `/rules`, `/canton`, `/server`, `/sinks`,
  `/runtime`) and the publisher service example.
- The browser-safe consumer (`@fairmint/cadf/consumer`, `/core`) and a test feed
  (`@fairmint/cadf/testing`).
- The Canton anchor: the Daml package `cadf-declaration` 0.5.0, package id
  `2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090`, which publishers and every
  observer's participant vet ([`daml/README.md`](daml/README.md)), and its Daml JS bindings
  (`@fairmint/cadf/daml-js`).

It recognises only that package: a validator, checker or daml-js lookup that named an earlier
`cadf-declaration` package id moves to 0.5.0.
