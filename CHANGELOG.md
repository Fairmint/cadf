# Changelog

Changes to the `@fairmint/cadf` npm package. The Daml package (`cadf-declaration`) is versioned
separately: see [`daml/README.md`](daml/README.md).

## 0.3.0

Changed (breaking):

- A correction request runs as the revision recorded with the new `CorrectionQueue.assign` before publication
  (`runCorrection`'s `revision` option, `nextCorrectionRevision`), so a run stopped before
  `complete` cannot publish a second one.
  Implementations of `CorrectionQueue` must add `assign(id, revision)` and return the revision from
  `running()` as `CorrectionTask.revision`.

Fixed:

- `effectiveMethodology` cuts a base name longer than 108 characters so the derived `.freeze-` name fits the
  schema's 128 (its suffix then also hashes the full base name); shorter names are unchanged.
- `CantonDeclarationLedger` finds a declaration by its command id whatever its arguments, so a retry
  with other arguments after deduplication expired is refused instead of creating a second one.
- The newest feed page (`/feed.json` and `/feed.atom` with no `since`) serves every item of the newest
  snapshot and its corrections whatever `pageSize` or `limit` say (SPEC 9.2); they bound `since` pages only.
- `MemoryFeedReader` orders publications, applies `settledBefore` and picks a key's first use by
  instant, not text, so `…:00.5Z` sorts after `…:00Z`; `compareUtcTimestamps` (exported from
  `@fairmint/cadf/server`) does the comparison.
- The `AlertSink` docs no longer call what a sink receives restricted-safe: `snapshot` and `preview`
  get full restricted reports, and a sink logs `report.summary` and `previewLines` instead.

## 0.2.0

Added:

- `@fairmint/cadf/server`: the public routes (SPEC 9) as framework-free handlers that return
  `Response`s, with strong `ETag`s and `304`; the `PublicFeedReader` interface and
  `MemoryFeedReader`. The feed handlers refuse a `limit` that is not an integer from 1 to
  `MAX_PAGE_SIZE` with 400 `invalid_limit`.
- `@fairmint/cadf/canton`: `CantonDeclarationLedger`, the publisher's `LedgerClient` on Canton
  through any Ledger JSON API v2 client, idempotent by command id.
- `@fairmint/cadf/runtime`: the feed job (`runJob`), the `AlertSink` interface, operator freezes over
  a `FreezeStore` (with `MemoryFreezeStore`), and `checkCorrectionRequest`.
- `@fairmint/cadf/runtime`: an optional `JobDeps.previews` (`PreviewLog`, with `MemoryPreviewLog`)
  makes the week-before release preview at-least-once: a later run sends one that failed or was
  never reached after its day was published.
- A failed release preview no longer stops the run: it alerts `failed`, the run's later days and its
  correction still run, and the job then fails with the preview's error.
- `@fairmint/cadf/publisher`: a kit for writing metric sources (strict `source_params` readers,
  `lazySource`, `hashInput`, `cutoffIso`, `SourceNotReadyError` with `SourceNotReadyError.is`,
  `SourceInputMissingError`).
- `@fairmint/cadf/core`: signing key ids (`signingKeyIdFor`, SPEC 7) and `ed25519RawFromSpki`.

Changed:

- `canonicalize` refuses sparse arrays.
- Profile checks look dimensions up as own properties only.

Fixed:

- `CantonDeclarationLedger` passes a `transactionFormat` that requests the created-event blob on submit
  (`DeclarationLedgerApi.submitAndWaitForTransaction` now takes it), so a first create returns its ref.

## 0.1.0

First release: `core` (canonical JSON, the salted Merkle tree, Ed25519 item signing, the document
types), `rules` (the release-rule engine), `publisher` (the seven-step run and in-memory adapters),
`validate` (schemas and `validateFeed`), the `cadf validate` CLI, and the spec and test vectors.
