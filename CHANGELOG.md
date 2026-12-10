# Changelog

Changes to the `@fairmint/cadf` npm package. The Daml package (`cadf-declaration`) is versioned
separately: see [`daml/README.md`](daml/README.md).

Merges to `main` publish releases. A pull request that bumps `version` in `package.json` releases
that version and moves the notes under "Unreleased" to a heading for it. Any other merge that
changes what ships releases the next patch, and its notes stay under "Unreleased" until the next
bump; a merge of docs, the demo or tests alone releases nothing. The
`ts-v<version>` tag on a merge commit says which version shipped it.

## Unreleased

- Consumer: `discover` (and so `sync()`) refuses a discovery document of another spec version with
  a `ConsumerError` that names both, `serves spec_version 0.2; this consumer reads 0.3`, instead
  of a schema error.
- SPEC 5.7, observer changes: a dropped observer loses automatic visibility, not always the means
  to confirm. While the active head's blob is served (root mode, or a full-mode head whose items
  are all public), it confirms a snapshot through that head by explicit disclosure, like any party;
  otherwise it relies on what it recorded, which also shows that a later log did not drop a
  snapshot it was shown. Wording only.

## 0.11.0

Not backward compatible: **cadf-declaration 0.5.0** makes a feed's log a strict chain, and
observer changes become their own step. The publisher pins 0.5.0 (package id `2c451fa9…`):
vet it on the publisher's and every observer's participant before upgrading.

### Not backward compatible: points and flows (spec 0.3)

Every document carries `spec_version` `0.3`, and readers refuse 0.2. Every metric is now a point
or a flow, and a flow's period follows one rule that anyone can check.

- Spec: new SPEC 3.3 (points and flows, the UTC-midnight period grid, the cutoff, edge rules),
  4.4 (flow release and hold: a release covers `[P, V+1)` from the previous release's end or
  `series_start`), flow corrections (section 8), Atom `entry/updated` is `as_of` for every item
  (9.3), and 9.6 (reading flows: one value per period, add distinct periods only). VERIFY adds the
  methodology checks M1 to M3, the item checks I1 to I5 (a new step 8 of "Check an item"; the log
  binding is now step 9), flow rows in "Check the release rules", and "Read flows".
- Methodology format 0.2 (`cadf_methodology`): every entry states `kind` (`point` or `flow`). A
  flow needs `series_start` and cannot set `round_down` (rounded periods would not add up),
  `never_decrease`, `large_change_holdout` or `max_share`; a holdout's `threshold_by` must name
  a point. A released flow's `series_start` never changes in a later version.
- Spec: a flow is held only when its schedule does not release, it is frozen, a
  `min_contributors` gate fails, or E is not after P; otherwise it MUST release, and a publisher
  that cannot compute the period yet delays the snapshot. A hold repeats the latest revision of
  its period recorded on the ledger before it. A flow correction corrects a release, never a hold,
  and is released after the item it replaces. A series stays in every snapshot while its
  methodology lists it, and keeps its kind and unit across methodology versions (a new kind or
  unit is a new key).
- Schemas: `period_start` and `period_end` must be UTC midnights (`$defs/periodBoundary`).
  Schema ids moved to `https://fairmint.github.io/cadf/schema/0.3/`.
- Types: `SPEC_VERSION` is `"0.3"`, `METHODOLOGY_FORMAT` is `"0.2"`, `MethodologyMetric.kind` is
  required, and the core entry point exports `MetricKind` and `PERIOD_BOUNDARY_RE`.
- Examples and vectors: the example methodology's `example.com/ledger_transactions_count`
  becomes the flow `example.com/ledger_transactions_submitted`; the snapshot vector and the feed
  and archive examples carry it as a held flow, also shown alone in `spec/examples/item-flow.json`.
  It also publishes the equity profile flow `equity/shares_issued` daily from its `series_start`
  (2026-12-31), released in the snapshot vector and in `createTestFeed`.
- Sources: `MetricSource.compute` takes one `ComputeRequest`, a point (`cutoff`) or a flow
  (`period`, `[start, end)` as `Date`s), with `metric_key` and `params`; every source states the
  `kinds` it computes. A flow value echoes its period (`period_start`, and `cutoff` its end); the
  publisher refuses a value that does not echo its request, a point value with a `period_start`,
  and (`checkSources`, also at `cadf serve` startup) a metric bound to a source of another kind.
  `lazySource(kinds, load)` states the kinds before it loads and refuses a loaded source that
  states others. `datedListSource` and `fixtureSource` compute points; the new `dailySumSource`
  computes a flow from one amount per UTC day, so adjacent periods add up by construction.
  `periodLabel` writes a period as `<start>/<end>`.
- Publisher: a flow releases `[P, V+1)` (`flowPeriod`), with `value_as_of` the period's last day
  (`periodValueAsOf`); its source is called only when it can release (a release day, not frozen,
  a new period). A hold (schedule, freeze, a `min_contributors` gate, or no new period after a
  raised `lag_days`, the new outcome `no_new_period`) repeats the last release's value, period,
  `value_as_of` and `released_at`. `min_contributors` on a flow counts contributors with a
  non-zero amount in the period. A flow correction recomputes the period of the item it replaces;
  correcting a held flow item is refused. A methodology that moves a released flow's
  `series_start`, earlier or later, is refused at the decide step. A gated flow whose source
  returns no per-contributor values is not held: deciding it throws, so the snapshot waits. A
  date is no longer decided after a later one (a run, a backfill or a lowered `feedStart`): the
  run refuses it, since its flow periods would overlap the later one's.
  `previewNextReleases` and `previewNextRelease` cover points only.
- Types: `ComputeRequest`, `Period`, `SourceParams` (now in `types`), `DayAmount`;
  `MetricValue.period_start`, `PreviousRelease.period_start`/`period_end` and
  `MetricDecision.period_start`/`period_end`. A `Store` must return the period of a flow's
  previous release from `loadPreviousRelease`, with `first_period_start` (its first released
  period's start), and count a correction (revision 2 or later)
  only once its anchor step is saved: a hold decided while a correction is decided but not yet
  anchored then repeats the revision before it, as the validator expects (`MemoryStore` does).
  A `Store` must also implement `latestDecidedDate(feedId)`.
  `lagDays` moved to the rules' date helpers (same
  export).
- `checkMethodology` names the flow rules in words (a flow without `series_start`, or with
  `round_down`, `never_decrease`, a holdout or `max_share`), refuses a `threshold_by` that names a flow, and
  refuses a profile key whose kind or unit differs from the bundled profile's.
- Examples: `examples/publish-and-serve.ts` and `examples/publisher-service` publish the flow
  `example.com/widgets_shipped` beside their point, from a source written against the period.
- Validator and consumer: the methodology checks M1 to M3 run in `methodologyDocumentErrors`
  (now `(m, { feedId, profiles })`) through the new `methodologyRuleErrors`, which
  `checkMethodology` shares, so both report the same texts. The item checks I1 to I4 are the new
  `itemPeriodErrors`, run by `ownItemChecks`: `cadf validate` reports them as the new check
  `item.period`, and the consumer's `verifyItem` gains `checks.period`, a failure that is not
  retried. I5 is `correctionPeriodErrors`, run in `snapshotCorrectionErrors`; it also requires a
  flow correction to be released after the item it replaces. The new `flowSeriesProblems` (S1 to
  S9) checks each series over the consecutive snapshots read, as the new check `series`: first
  release, holds that repeat the latest revision recorded before them, contiguous releases, the
  release end and day, holds only for a reason the rule allows, a series missing from a snapshot
  (points too), an unchanged `series_start`, corrections of releases only that pass the release rule they cite,
  and an unchanged kind and unit. A series is taken as new only when every earlier snapshot was
  read or the snapshot before lists it, and an item is a release only when compared with the
  item before it, never because it ends at E (a hold can, after a raised `lag_days`). A series with an
  unread snapshot in between is a warning (`series <series> not checked between <d1> and <d2>`),
  never a gap, and the check passes only when it compared a pair and left nothing unchecked
  (`SeriesProblems.compared`). The profile check's text for
  a point with a period is now `<key> is a point and must not carry a period`.
- Vectors: `vectors/flows.json` holds methodologies, items and series of snapshots, valid and
  invalid, across methodology versions, each with the exact problems VERIFY's M1 to M3, I1 to
  I5 and S1 to S9 report, and `reading_checks`: the amount a reader takes per period and over
  ranges (SPEC 9.6).
- Consumer: `flowPeriods(items)` reads one flow series as one amount per distinct period, oldest
  first: the period's item with the latest `release.released_at` stands (SPEC 9.6), which is its
  latest revision the reader holds, directly or through a hold, so a held period counts once.
  `sumFlow(items, from, to)` adds the periods in `[from, to)` and throws on a range off the grid,
  one that splits a period (or names a day that does not exist), overlapping periods, or time no released period covers. Both are
  exported from the package root and `/consumer` with the type `FlowPeriod`. `latestBySeries`
  (and `FeedFollower.latest()`) gives a flow's newest period at its latest `released_at`, not
  the item with the newest `as_of`, so a hold published before a correction no longer wins.
- Server: every Atom `entry/updated` is the item's `as_of` (a flow's was its `period_end`). A
  flow's `entry/summary` states only its period, such as `for 9 Dec 2026 (UTC)` or
  `for 1 Oct – 31 Dec 2026 (UTC)`, and never claims the value is held.
- Demo: a flow is charted as one bar per distinct period, as wide as the days it covers, and the
  card, the table and the tooltip show its period.
- Registry: the four `fairmint.com/canton_*` keys registered as points measured one day's
  activity, so they are retired, never reused, and replaced by the flows
  `fairmint.com/canton_transactions_submitted`, `canton_traffic_consumed`,
  `canton_coin_spent_on_traffic` and `canton_app_rewards_redeemed`. Fairmint's feed becomes the new
  feed `fairmint` (methodology `fairmint-v1`); `fairmint-equity` is retired. The registry gains a
  "Retired keys" table format, the naming rule (a flow SHOULD be a past-participle event, the unit
  only in `unit`) and the retirement rule, also in `GOVERNANCE.md`, `CONTRIBUTING.md` and the
  profile template: before 1.0 a key MAY be retired in a minor version; from 1.0 it is deprecated
  with a sunset first. The equity profile (still 0.1) defines `equity/shares_issued` over
  `[period_start, period_end)`.

### Contract (cadf-declaration 0.5.0, ENG-3491)

- `CadfDeclaration_Extend` now archives the declaration it follows, like
  `CadfDeclaration_Advance`, so a declaration has at most one successor through the choices and
  a second extend fails on the ledger. (A choice cannot change from nonconsuming to consuming in
  a smart contract upgrade, so the choice stays nonconsuming and its body archives `self`.)
- The next declaration must keep its predecessor's observers, and a history of more than one entry
  must name its `previous` (an `ensure` rule: only a feed's first declaration starts a log).
- New `CadfDeclaration_ChangeObservers`: replaces a declaration with a history by a copy with
  other observers. The snapshot and history are unchanged and the log gains no entry. One change
  either removes observers or adds them, never both.
- The ledger still cannot stop the sole signatory from creating a second chain directly (Canton
  3.x has no contract keys); the validator's fork check still catches it.
- Rollout: vet 0.5.0 on the publisher's and every observer's participant, then unvet 0.4.0 and
  0.3.0 on the publisher's participant, so 0.4.0's non-archiving extend can no longer run.

### Publisher

- Before the next snapshot, the publisher changes the head's observers in separate
  transactions, removals first, then additions, then the advance, so a dropped observer never
  sees who joins or any later declaration. It does see the copy its removal creates.
- It keeps exactly one active declaration per feed with a log, archiving any earlier one still
  active, including a head a 0.4.0 extend left active.
- `CantonDeclarationLedger` refuses to advance, or change the observers of, a declaration
  another command already followed ("would fork the log"), and refuses observer changes until
  the pinned release supports them.
- Moving a feed with earlier declarations onto a log requires the configured observers to match
  the newest earlier declaration's: move first, then change the observers.
- Breaking: `LedgerClient.advanceDeclaration` no longer takes a choice argument;
  `LedgerClient.changeObservers` and `Store.saveObserverChange` are new and required; `LogRecord`
  gains `observer_changes`; `LogOutput` no longer has `mode` (a saved plan 0.10 made to extend
  the head, or to advance it with observers other than the head's, cannot finish here: finish it
  with 0.10 before upgrading or unvetting 0.4.0). The entry point exports
  `newestDeclaration`, `observerChangeCommandId` and the type `ObserverChange`.
- Log documents list each entry's `observer_changes` (`spec/schema/log.schema.json`). The head is
  the last entry's newest declaration, and the next entry's `previous` names it.
- Server: discovery reports `log`, and the log route serves the log, whenever a feed has one,
  whatever its configured history (ENG-3499).

### Validator

- The head and each declaration checked on the ledger must match their log entry's date and
  revision, and a correction's `supersedes` must name the same date's previous revision
  (ENG-3491). The fork check fails an active declaration an observer change already replaced.
- Per-snapshot anchoring (ENG-3500): `cadf validate` and `validateFeed` report, for each
  snapshot, `anchored`, `not_anchored` or `unchecked`, with what confirmed it (`via:
  "declaration"` or `"log"`) and a one-line reason, in a new `snapshots` member of the report,
  in `--json` and in the text report. Without `--ledger`, every snapshot is `unchecked`. New
  exported types `AnchorStatus` and `SnapshotAnchor`.
- The disclosure check (route B) no longer fails the head when the publisher advances during the
  run (ENG-3499): when the ledger refuses the head, the log is read once more, and if it extends
  the first one its new head is checked instead.
- Breaking: `HeadCheck.archived` is now `HeadCheck.maybeMoved`, set for archived and refused
  heads (exported from `@fairmint/cadf/consumer` and `@fairmint/cadf/validate`). A failed head
  sets `lookupFailed` when the ledger could not be read, and the snapshots it covers are then
  `unchecked`, not `not_anchored`.
- `pqsDeclarationFetcher` (and `PqsQuery`): a `DeclarationFetcher` that reads declarations from
  a Participant Query Store database through a caller-supplied `query(sql, params)` (ENG-3502).
  It does not compare the create's update id and record time: PQS has no record time.
- A methodology URL shared by several feeds has its `feed_id` checked for each feed that cites
  it, and each item citing another feed's methodology fails `item.methodology`.
- CLI: `--state` is written to `<file>.tmp` and renamed over the file, so a failed write no
  longer truncates the saved heads; it prints the report, then exits 2 with `--state <file> could
  not be written`.

### Consumer and sinks (ENG-3392)

- With a route A fetcher (`readsArchived`), `verifyLog` and `syncFeed` read the head's `previous`
  while the participant holds it and fail the log when its history is not a prefix of the head's
  log (VERIFY route A step 3), as `cadf validate --ledger` already did (`previousCheck` in
  `validate/head`).
- `ItemSink`, `ITEM_CSV_COLUMNS`, `itemCsvHeader`, `itemCsvRow` and `itemJsonlLine`
  (browser-safe): CSV is RFC 4180 with CRLF and a stable column order, `dimensions` as canonical
  JSON; JSONL is one canonical (RFC 8785) item per line.
- New Node.js entry `@fairmint/cadf/sinks` with `csvFileSink` and `jsonlFileSink`, which append
  `newlyEffective` items to a file, skip an `item_id` already there, cut off a record a crash
  left unfinished, refuse a file of another layout, and refuse further writes after a failed
  append until a new sink is opened.
  A JSONL line must pass the served-item schema, and a CSV row must have every column and an
  `item_id`, before its id is reserved.

### Publisher service (ENG-3502)

- `cadf serve`, a reference publisher service: a methodology file and a sources module in, a
  served, Canton-anchored feed out. Configured from `CADF_*` variables, with a file-backed store
  and archive, a Dockerfile, `examples/publisher-service/` and `docs/publishing.md`. Without
  `CADF_LEDGER_JSON_API_URL` it runs as an in-memory demo, which it refuses on MainNet.
- `MemoryStore.export()` and `restore()`.
- Fairmint's seven `fairmint.com/` extension metric keys registered under
  `extensions/fairmint.com/`.

### CNS discovery (ENG-3394)

- New `discoverByCns(name, scanUrl, options)` and `lookupCnsEntry` (consumer): resolve a CNS (ANS)
  name through a Scan API (`/v0/ans-entries/by-name/<name>`), take the entry's `url` as the
  discovery URL and refuse a discovery document whose publisher is not the entry's owner (or whose
  `publisher.cns_name` differs from the name). Expired entries and non-`https` urls are refused.
- `cadf validate --cns <name> --scan-url <url>` (and `validateFeed({ cns })`; `baseUrl` is now
  optional, exactly one of the two) starts from a CNS name and adds the owner check to `discovery`.
  When that check fails, no feed of the document records a head in the report (`--state`).
- `followFeed(found.url, { cns: found.cns })` repeats the owner check on the discovery document
  each sync reads, before any page. Both CNS paths refuse a Scan URL that is not `https` (plain
  `http` only for a loopback host) before asking it.
- SPEC 9.1 names the CNS field (`url` holds the discovery URL) and how a consumer resolves it;
  section 16 now says the host is bound to the party when the consumer starts from a CNS name.
- docs: how a publisher creates the CNS entry (publishing.md) and how a consumer starts from one
  (consuming.md).

### Docs

- SPEC section 16, "Enforcement boundary" (ENG-3376): for each guarantee, whether the contract,
  a validator, a reader of the declarations, a reviewer or publisher trust alone enforces it, and
  what no check detects.
- `GOVERNANCE.md`, governance document v1 (grant section 2.11, ENG-3383): repository layout,
  review group (Fairmint a member, Blockworks pending confirmation), one publisher approval plus
  one consumer approval once a consumer is a member, immutable definitions, extension graduation, deprecation, ownership.
- `docs/data-platform-mapping.md` (ENG-3392): items to warehouse tables, keys, types, time,
  rounding and corrections.

## 0.10.0

Not backward compatible: **spec 0.2** and the **history log**. `spec_version` becomes `0.2`, and
the consumer and the validator accept `0.2` only. Publishers and consumers upgrade together: see
**Migration**.

### Highlights

- **History log.** A feed keeps one log of every declaration it creates, corrections included
  (SPEC 5.7). Each declaration carries `history` (`size`, `root`, `previous`): the log root as of
  that declaration. The next declaration advances the current one through
  `CadfDeclaration_Advance`, which archives it in the same transaction, so a feed has one active
  declaration, the **head**, and its log commits to every snapshot (SPEC 6, History). Before, every
  declaration stayed active for good.
- **cadf-declaration 0.4.0** adds `CadfDeclaration_Extend`, the non-consuming form of the advance.
  A full-mode feed uses it only when the next declaration drops an observer, so the current one
  stays active as that observer's last. 0.3.0 was superseded before any participant vetted it; do
  not vet it.
- **One check of the head covers every snapshot.** A consumer or validator rebuilds the log from
  the new log document, checks every snapshot's entry and proofs against it, and confirms the head
  on Canton. A snapshot whose own declaration was advanced is not a failure; a snapshot no active
  declaration commits to is.
- **A rebuilt history is caught.** `followFeed` and `cadf validate --state <file>` record every head
  they verify, and a later log must extend each one. One rule, per feed, in both (VERIFY "Check the
  log" step 4): a head is recorded only once its log rebuilt and extends the recorded heads, the
  ledger confirmed it, the fork check found no fork, every snapshot checked passed (one holding an
  item of another feed fails), each archive read served every log entry of its date (one that cannot
  be read serves none), and every copy of an item the feed served whose own checks passed bound to
  its snapshot. Neither records it from a read in which a feed page cannot be read or its envelope
  fails (the feed schema without its items, and its feed, network, publisher, key and spec version
  against discovery, one check for both): `cadf validate` withholds the head, and `syncFeed` throws.
  `cadf validate` also withholds it when the ledger or prefix check of a declaration it looks up
  fails, checks only it runs. An item that fails only its own checks (a bad signature, or an entry
  of `items` that is not an object) does not hold the head back, nor does a failure in another
  feed. `syncFeed` keeps such an entry as that item's own rejected failure and syncs the rest of the
  page; it threw before. A discovery document that lists a feed or a key id twice, which `discover`
  refuses, records no head in `cadf validate` either: no feed of that document records a head, and
  a feed listed twice is checked as first listed. The specification (section 9.1) now says each
  feed id and signing key id appears once and a reader MUST refuse a document that repeats one.
  While a head is not recorded, no item of its feed is verified through it: the consumer keeps each
  one pending with `log: head not recorded: <reason>`.
- **A feed with a log never returns to keep active.** A feed with recorded heads whose discovery
  says `keep-active` fails, in the consumer (even with `checkArchive: false`) and the validator. Nor
  is it removed silently: `cadf validate` run on every feed fails a feed with recorded heads that
  discovery no longer lists, and keeps its heads.

### Added

- Spec: SPEC 5.7 (the log: entry, leaf, RFC 6962 tree, inclusion path and RFC 9162 consistency
  proof), SPEC 6 History, the log document (SPEC 9.5, `log.schema.json`), discovery
  `feeds[].history` (`log` or `keep-active`) and `log_url`, and per archive snapshot
  `declaration.log_index`, `declaration.history`, `log_proof` (inclusion in the current head's log,
  computed when served, so an archive's `ETag` changes with every new head) and `consistency_proof`
  (from the previous declaration's log). `vectors/log.json`; `spec/examples/log.json`.
- Core: `logEntryBytes`, `logLeafHash`, `logRoot`, `logInclusionPath`, `consistencyProof`,
  `verifyConsistency`.
- Publisher: `PublisherConfig.history` (`"log"`, the default, or `"keep-active"`) and a `log` step
  between commit and anchor, which reserves the snapshot's log position before anything is
  submitted. A feed whose declarations have no history moves into a log on its next snapshot (see
  **Migration**). `MemoryLedger` keeps an active set and applies the Daml checks.
- Canton: `CantonDeclarationLedger` creates the first declaration, then advances or extends the
  head, and archives legacy declarations once a log commits to them. Every command prefers
  `CADF_DECLARATION_PACKAGE_ID` (0.4.0) through `packageIdSelectionPreference`. A reply lost after
  an advance is recovered from the head's successor. `DeclarationChoice`, `DeclarationCommand`,
  `isInactiveContractError`.
- Server: the `/<feed_id>/log?start=&limit=` route, paged by up to `MAX_LOG_PAGE_SIZE` (10000)
  entries with `next_start` (`logResponse`, `buildLog`, `parseLogQuery`, `servedLog`), and
  `/<feed_id>/log/consistency?from=<m>`, the consistency proof from an earlier log size to the head
  (`logConsistencyResponse`, `buildLogConsistency`; `log.schema.json` `$defs/consistency`).
  `ServingConfig.history`, `PublicFeedReader.feedLog`, `publishedLogOf` and `LogLister`. A log
  that does not rebuild to its head's root is never served: the log and archive routes answer 503
  `log_unavailable`; a `keep-active` feed answers 404 `log_not_found`. The log ends at the newest
  published snapshot, so every entry it lists is in an archive.
- Consumer: `verifyLog`, `LogVerification` (its `candidateHeads` add the head before any snapshot is
  checked: persist `SyncResult.heads`), `LogContext`; `SyncOptions.heads` and `.ledger` (confirm the
  head on Canton; a route A fetcher that lists active declarations also runs the fork check, and a
  listing that fails fails the log); `SyncResult.log` and `.heads`; a `log` event; `verifyArchive`
  takes the checked `log`; `SnapshotVerification.snapshotProblems` (the snapshot's own checks, an
  archived item of another feed, and its archived items' bindings, without the items' own checks, so
  a sibling's bad signature no longer fails another item's binding); `FollowOptions.ledger`.
  `FollowState` version 2 adds `heads` (`followFeed` still reads version 1).
- Validate: `FeedLog`, `verifyLogDocument`, `snapshotLogErrors`, `itemLogErrors`,
  `logProofErrors`, `recordedHeadErrors`, `withRecordedHead`, `RecordedHead`, `confirmHead`,
  `forkErrors`, `headMatchErrors`, `readLogPages`, `logConsistencyErrors`, `logConsistencyUrl`;
  `ValidateOptions.recordedHeads` and `ValidationReport.heads`, which gains a feed's head only when
  that feed passed (the head rule above, plus the ledger and prefix checks of each looked-up
  declaration, which only the validator runs; failures in other feeds and items failing only their
  own checks do not withhold it). With `--ledger`, a feed with a log is checked through its head
  once (its create's update id and record time included), and route A also lists the feed's active
  declarations: one that forks the head's log fails, and an active declaration with no history
  passes only when the head's log has an entry with its contract id that commits its root, its
  `as_of` and its revision (revision 1 exactly when it supersedes nothing; the log leaf does not
  hash the contract id), in the fork check and in the prefix check of each looked-up declaration. A
  declaration the log lists as active that the ledger reports archived, or whose check the ledger
  rejected, is a warning naming the reason; one not found is not reported. Route A
  (`DeclarationFetcher.readsArchived`) also reads each archived declaration, and the head's
  `previous`, while the participant holds it. A head archived during the run has the log read
  again, and every archive date already checked must serve each of the new log's entries of that
  date. The validator keeps each feed's items and snapshots apart (another feed serving the same
  item id or snapshot leaves this feed's checks in place), checks every distinct copy of an item a
  feed served, from its walk or its archives, in full (its own checks and its binding), and
  withholds the head when an archive the run was asked for (`--date`) cannot be read.
- Runtime: `methodologyWithHash(freezes, methodology)` and `JobDeps.methodologyFor`. A held
  correction finishes under the methodology it was decided with, found by its hash in the freeze
  history, whatever the freezes are now; when none reproduces it, the correction is blocked and
  alerted as failed, naming the hash.
- CLI: `cadf validate --state <file>`.

### Breaking

| Area | Before | After (migration) |
| --- | --- | --- |
| Spec | `spec_version` `0.1` | `0.2` in every document, item and declaration. 0.1 documents are refused |
| Spec | Schema `$id`s under `https://fairmint.github.io/cadf/schema/0.1/` | Under `.../schema/0.2/`. Update any `$ref` to the old ids |
| Spec | A publisher MUST NOT archive a declaration | Every anchored snapshot stays confirmable through an active declaration whose log holds it. A validator fails a snapshot no active declaration commits to |
| Discovery | No `history`; `declaration_template.package_id` 0.2.0 or `null` | `feeds[].history` required, `log_url` with `log`; the package id is 0.4.0's |
| Archive | Declaration references had no log members | In a feed with a log each snapshot has `log_index`, `history`, `log_proof` and `consistency_proof` |
| Validate | Route B (`--disclosure`) ran `CadfDeclaration_Check` from 0.2.0 | Pinned to 0.4.0 (`CADF_CHECK_PACKAGE_ID`). It confirms only an active declaration: in a feed with a log, the head |
| Publisher | `Store` had no log; `LedgerClient` only created | `Store` gains `appendLog` (an atomic write that fails unless the log still has the size the writer read), `loadLog`, `markArchived` and `anchoredSnapshots`. `LedgerClient` gains `advanceDeclaration`, `archiveDeclaration` and `activeDeclarations` |
| Publisher | `STEPS` ended commit, anchor | `log` between commit and anchor |
| Server | `ServingConfig.declarationPackageId: string \| null` | Optional `string`; leave it out for the newest release |
| Server | `PublicFeedReader` had no log | `feedLog(feedId)` is required. `MemoryFeedReader.fromStore` needs a store with `loadLog`; the constructor takes the log loader as a third argument |
| Consumer | `FollowState` version 1 | Version 2, with `heads`. Save `toJSON()` as before |
| Consumer | `pollFeed(feed, state, options?)` checked a page's `feed_id` and paging members | `options.discovery` is required: each page's envelope is checked against it as `cadf validate` checks it, and a page of another network, publisher, key or spec version throws `ConsumerError` |
| Consumer | `FeedPoll.items`, `SyncedItem.raw` and the `verified` event's `raw` were `JsonObject` | `JsonValue`: an entry of `items` that is not an object is kept and fails its own schema check. Read an item's id from `verification.itemId` |
| Runtime | `JobDeps` had no `methodologyFor` | Required; pass `methodologyWithHash(freezes, methodology)` |

### Migration

Publishers:

1. Vet cadf-declaration 0.4.0 on the publisher's participant and on every observer's participant
   (each party in `CADF_OBSERVER_PARTIES` or discovery `observer_parties`) before the first run of
   0.10.0. An advance has every observer as an informee, so an unvetted observer fails every
   anchor. Do not vet 0.3.0.
2. Implement the new `Store` methods in a durable store: `appendLog` must be one atomic write per
   feed (one writer at a time), and each snapshot's `log_index` must be stored.
3. Upgrade the publisher and the server together and keep `history` the same on both
   (`PublisherConfig.history`, `ServingConfig.history`; default `"log"`).
4. The first run moves an existing feed into a log: the log takes every earlier snapshot in
   anchoring order (anchor record time, then `as_of`, then revision), the new declaration advances
   the newest legacy declaration, and every other legacy declaration is then archived with command
   id `cadf-<feed_id>-archive-<contract id prefix>`. The run is idempotent and resumes where it
   stopped. A full-mode legacy declaration whose observers the new one lacks stays active.
5. `"keep-active"` keeps the old behaviour (every declaration active, no `history`). It applies
   only to a feed that has no log yet.

Consumers and checkers:

- Upgrade to 0.10.0 before the publisher serves spec 0.2: 0.9.0 refuses its documents, and 0.10.0
  refuses 0.1 documents.
- Keep the saved `followFeed` state: version 1 is read, and from then on the heads are recorded.
- A checker by disclosure (route B) vets 0.4.0 on its own participant, and checks the head served
  in the log document. Route A readers read the head; an archived declaration is read only until
  the participant prunes it.
- Schedule `cadf validate --state <file>` with a kept state file to catch a rebuilt history.

## 0.9.0

Not backward compatible (0.x): see **Breaking** for every change and its migration. `spec_version`
stays `0.1`.

### Highlights

- **One-call consumer.** `followFeed(baseUrl)` reads discovery, polls, verifies and stores, and
  keeps one saved state. `sync()` returns `newlyEffective`; `latest()` gives the newest verified
  value of each metric. The package root, `@fairmint/cadf`, is now the consumer.
- **Testing entry.** `@fairmint/cadf/testing` serves the spec's example feed in memory, with real
  signatures, so a consumer can test its integration offline, including corrections and tampered
  items.
- **One-line server.** `createFeedHandler(host, { basePath, cors })` serves every route of the
  spec on any Fetch API runtime.
- **Security fixes** in signature decoding and the item store (below).
- **Ready to open.** `SECURITY.md`, `CONTRIBUTING.md` and a code of conduct are new. The package
  stays restricted to the `@fairmint` npm organization for now.

### Security

- Signatures and public keys must be canonical base64 (RFC 4648 section 3.5). Before, setting the
  unused padding bits produced a second, fully verifying copy of any signed item. SPEC 1 now says
  so, and `vectors/snapshot.json` gains `non_canonical_base64`, a signature and a key to reject.
- A copy that fails its checks (a forged value, an unknown key id) can no longer remove a genuine
  item from an `ItemStore`. Only two verified copies with different bytes are a conflict.
- A forged copy under a key id discovery does not list can no longer stay pending for good. It is
  rejected a week after it was first held (`UNKNOWN_KEY_GRACE_MS`), a held copy that still fails
  its item checks causes no archive fetch, and the store holds at most 1000 unverified copies,
  dropping unsigned ones before one the publisher signed (`UnverifiedCopy.since`, `.signed`).
- `verifyItem` no longer fetches the methodology URL of an item whose signature failed, so an
  unsigned item cannot make the consumer request an arbitrary URL. `MethodologyCache` is bounded.
- A correction must replace the latest earlier revision of its date. The consumer and the
  validator reject one that skips a revision, and `effective()` never holds two revisions of one
  metric and date.
- `cadf validate` no longer fetches the methodology URL of an item whose signature failed.
- `previewLines` no longer holds a value the quarter-start release has not published, and
  `logAlertSink` logs a failure's error name only, not its message or a waiting reason, which can
  quote private inputs. A sink for a restricted channel reads them from the objects it is given.

### Added

- Consumer: `followFeed` (`FollowState`, version 1), `SyncResult.newlyEffective` and
  `noLongerEffective`, `SyncedItem.ok`, `problems`, `status` and `archiveChecked` (false when the sync skipped the archive, so empty `archiveProblems` is not read as a pass), `onEvent` progress events,
  `signal` and `timeoutMs` on every call (`DEFAULT_TIMEOUT_MS`, 30 s, body included),
  `itemSeriesKey`, `seriesOf`, `latestBySeries`, `problemsOf`, `START_CURSOR`, and the
  `Methodology` types. A throw from `onEvent` fails the sync and leaves the store and the saved
  state as they were.
- `@fairmint/cadf/testing`: `createTestFeed` (`publishDay`, `correct`, `tamper`, an in-process
  `fetch`, or `listen` for a local port) and `exampleMethodology`.
- Server: `createFeedHandler` (`basePath`, opt-in `cors`), `routeFeedRequest`,
  `feedErrorResponse`, `parseFeedQuery`, `isMethodologyName`. New errors: 400 `invalid_date` and
  `invalid_path`, 404 `not_found`, 405 `method_not_allowed`, and 503 `host_misconfigured` for an
  invalid `pageSize` or `settleSeconds`. The handlers accept a `null` `If-None-Match`, as
  `Headers.get` returns it. The server no longer uses `Buffer`.
- Runtime: `logAlertSink`, a ready-made `AlertSink` over any structured logger.
- Publisher: `Store.incompleteDates` (optional; a run then reads only unfinished days) and
  `isSnapshotComplete`.
- Validate: `declarationMatchErrors` (compare a ledger declaration with its archived snapshot),
  `methodologyDocumentErrors`, `methodologyHashErrors`, `parseDocument`, `snapshotCorrectionErrors`.
- `examples/publish-and-serve.ts`: a runnable publisher quickstart. Every TypeScript sample in the
  README and guides is type-checked by the tests.
- `cadf validate --help` lists every `CADF_LEDGER_*` variable.

### Breaking

| Area | Before | After (migration) |
| --- | --- | --- |
| Package root | `@fairmint/cadf` re-exported core, publisher, rules and validate | It is the consumer. Import the rest from `/core`, `/publisher`, `/rules`, `/validate` |
| Package root | `seriesKey(metric)` from the root was the rules function (`key:k=v,...`) | Import it from `/rules`. The consumer's series of an item is `itemSeriesKey(item)`, a different key |
| Consumer | `START` | `START_CURSOR` |
| Consumer | `ItemStore.add(raw, { verified })` | `add(raw, { status: "verified" \| "pending" \| "rejected" })` |
| Consumer | `StoredItem.verified`, `.item_id` | `.status`, `.itemId`; verified copies carry `item: CadfItem` |
| Consumer | `store.unverified()` | `store.pending()` (to check again); `store.rejected()` (failed for good) |
| Consumer | `effective()` returned stored copies | Returns `VerifiedCopy[]`: use `.item`, or `store.items()` |
| Consumer | `AddResult.item_id`, `ItemVerification.item_id`, `ItemBinding.item_id`, `SnapshotVerification.contract_id` | `itemId`, `contractId`. `ItemVerification` gains `retryable` |
| Consumer | `ItemStoreState` version 1 | Version 2. `fromJSON` still reads version 1 |
| Consumer | No deadline | 30 s per request: raise `timeoutMs`, or pass `Infinity`. A value that is not positive throws |
| Consumer | `MethodologyCache(...)` cached failures | Failures are retried; the constructor takes `MethodologyCacheOptions` (`maxEntries`, default 100) |
| Consumer | A failed signature still checked the methodology | Reported "not checked: the signature failed"; read the signature check |
| Consumer | A methodology listing one metric and dimensions twice passed | `verifyItem` fails it |
| Core | `fromBase64` accepted any padding bits | Throws on non-canonical base64 |
| Core | `verifyInclusion` without `index`/`treeSize`; any side | Both required. For a bare fold use `rootFromPath`, which throws on a bad side |
| Core | `toHex`, `fromHex`, `concatBytes`, `sha256`, `randomBytes`, `randomSaltHex` | Use `sha256Hex`, `toBase64`/`fromBase64`, or the platform |
| Core | `hashedBytes`, `nodeHash`, `LEAF_PREFIX`, `NODE_PREFIX`, `splitPoint`, `expectedSides`, `compareUtf16`, `findUnpairedSurrogate` | Use `leafHash`, `merkleRoot`, `rootFromPath`, `verifyInclusion` |
| Rules | `decAdd`, `decAbs` | `decSum([a, b])`; `decCmp` with `decSub` |
| Rules | `isDecimal("-0")` was true | False: a metric source returns `"0"` |
| Publisher | `PublisherConfig.pad_to_tree_size`, `methodology_url`, `feed_start`, `serve_disclosure_reference` | `padToTreeSize`, `methodologyUrl`, `feedStart`, `serveDisclosureReference` |
| Publisher | `ArchiveWriter.put` returned `{ version_id }`; `MemoryArchive.objects` | `{ versionId }`; entries use `contentType`, `versionId` |
| Publisher | `RuleInput.threshold_by_value`, `released_at`; `ReleasePreview.metric_key`, `release_date`; `DecisionReport.feed_id`; `MemoryDeclaration.command_id` | `thresholdByValue`, `releasedAt`; `metricKey`, `releaseDate`; `feedId`; `commandId` |
| Publisher | `compareDecimal` | `decCmp` from `/rules` |
| Publisher | `declarationArgs`, `archiveSnapshot`, `archiveMethodologyKey`, `declarationCommandId` exported | Internal |
| Publisher | A correction the rule holds published the previous release | Throws `PublisherError` (frozen, not a release day, or held) |
| Runtime | `runJob(deps, kind, now)`; `JobKind` | `runJob(deps, now)`: drop the kind |
| Runtime | `JobDeps.store`, `JobDeps.feedStart` | Read from `deps.context()`: set `config.feedStart` there. Missing, it throws |
| Runtime | `JobResult.correction.status`: `done` or `failed` | Also `retrying` |
| Runtime | Any correction error failed the request | Only a `PublisherError` calls `CorrectionQueue.fail`; others are retried next run |
| Runtime | `previewLines` included each metric's projected value | No value. A restricted sink reads `preview.decision.published_value` |
| Canton | `createArguments`, `isReplayError`, `normalizeRecordTime` | Removed |
| Validate | `LEDGER_ENV`, `declarationFetcherFromEnv`, `disclosureFetcherFromEnv` | Build `jsonApiDeclarationFetcher` or `disclosureDeclarationFetcher` with options; `clientCredentialsToken` for OAuth |
| Validate | `CADF_DECLARATION_BY_NAME`; `DISCOVERY_PATH` | `CADF_DECLARATION_TEMPLATE_ID` from `/canton`; `DISCOVERY_PATH` from the root or `/consumer` |
| Validate | `Reporter`, `ledgerErrorCode`, `parseRevision`, `signingKeyBytes`, `SCHEMA_BASE`, `SCHEMA_FILES`, `schemaRegistry`, `SchemaRegistry`, `cadfCheckTemplateId` | Internal |
| Validate | Schema problems read `<path>: <message>` | `schema: <path> <message>` (`/` for the root) |
| Validate | Item and key times compared to the millisecond | Full precision: a `released_at` 1 µs after `record_time` fails |
| Spec | Schema `$id`s under the placeholder `https://cadf.invalid/schema/0.1/` | Under `https://fairmint.github.io/cadf/schema/0.1/`, where the demo site serves each schema. Update any `$ref` to the old ids |

### Fixed

- The ledger check accepts a declaration created under `cadf-declaration` 0.3.0, whose bindings
  0.8.0 ships. A disclosure check still runs through 0.2.0 by default until publishers vet 0.3.0.
- Timestamps compare at full fractional precision whatever their offset: `latestBySeries` orders
  `as_of` values below a millisecond apart, `declarationMatchErrors` and `CantonDeclarationLedger`
  no longer accept a ledger `asOf` a microsecond off when it carries an offset, and a record time
  with an offset keeps its fractional digits.
- Corrections of dates older than the participant's pruning horizon can be anchored.
- `CantonDeclarationLedger` reads only the declarations it needs, without created-event blobs, and
  reports "declaration not found" only for a real not-found error.
- An invalid `pageSize` no longer makes the feed loop forever or look empty.
- The server checks request syntax itself (dates, cursors, limits, percent-encoding).
- A job run no longer re-reads every snapshot since the feed's start, and overlapping runs cannot
  mix two methodologies in one snapshot.
- The validator reports a correction that does not replace the latest earlier revision.
- The validator fails a `released_at` or `record_time` that is not a real instant (February 30),
  which it used to skip.
- `clientCredentialsToken` requests time out (`timeoutMs`, default 30 s) and take a `signal`, so a
  stalled token endpoint no longer hangs `cadf validate --ledger`.
- `CantonDeclarationLedger` refuses a declaration whose command id created one it supersedes,
  instead of creating a second one under that id.
- The default User-Agent no longer names a stale version.

### Demo

- The Code tab offers a quickstart, a daily Node.js job, a browser version, the plain HTTP calls
  and the CLI, each filled in with the page's feed and run by the demo's tests.
- The Verification view is driven by `syncFeed`'s `onEvent` hook instead of its own copy of the
  consumer's steps.
- The page opens on a labelled example feed; any publisher's URL works. Metric names come from the
  methodology, and metrics whose descriptions start alike get distinct names.
- The page says it does not check declarations on Canton (a static page has no participant to
  ask), and the Code tab's Canton ledger option shows the code that does: `jsonApiDeclarationFetcher`
  and `declarationMatchErrors` on each synced archive, tested against a fake Ledger JSON API.
- The site serves the JSON Schemas at their `$id`s.

## 0.8.0

Not backward compatible: a minor version (0.x), not a patch. `spec_version` stays `0.1`.

Changed:

- `@fairmint/cadf/daml-js` is generated from `cadf-declaration` 0.3.0: `CadfDeclaration` gains the
  optional `history` field, the `History` type and the `CadfDeclaration_Advance` choice. Nothing
  in the library uses them yet; the specification change that does is under review. TypeScript
  that builds a `CadfDeclaration` must now give `history` (`null` for none). Decoding a declaration
  created under 0.1.0 or 0.2.0, which has no `history`, gives `history: null`.
- The template is registered under the package id of every released `cadf-declaration`, not only
  the one it was generated from, so a declaration the ledger reports under 0.1.0 or 0.2.0 still
  resolves with `lookupTemplate`.

## 0.7.1

Fixed:

- The ledger check accepts a declaration created under any released `cadf-declaration`, not only
  the package id discovery pins. A publisher creates by package name, so once its participant vets
  0.2.0 its new declarations are created under 0.2.0 while its earlier ones stay under 0.1.0; the
  validator failed whichever side the pin did not name. The pin still passes when this validator
  does not know it. SPEC 9.1 and VERIFY say so.

## 0.7.0

Not backward compatible: a minor version (0.x), not a patch. `spec_version` stays `0.1`.

Breaking (archive readers): the archive's declaration reference gains two optional members,
`template_id` and `synchronizer_id` (SPEC 9.4). The 0.1 archive schema allows no other declaration
member, so `@fairmint/cadf` 0.5.0 and earlier (the validator and the consumer's `verifyArchive`)
refuse an archive that carries them. Upgrade readers first. A publisher MUST NOT serve the members
until its readers have upgraded: the reference publisher and server serve them only when configured
to (`PublisherConfig.serve_disclosure_reference`, `ServingConfig.serveDisclosureReference`, both off
by default). An archive without them stays valid to every reader.

Breaking (library API, `@fairmint/cadf/validate`):

- `DeclarationLookup` gains two statuses: `rejected` (the ledger refused a disclosure check because
  of the declaration) and `uncheckable` (the declaration cannot be checked by disclosure). Code that
  switches exhaustively on `status` must handle them.
- `DeclarationLookup` `active`: `template_id` is now `string | null` (null when a disclosure check
  could not confirm the package), and it gains optional `warnings`.
- `DeclarationContext` gains an optional `declaration` (the served declaration reference). The
  validator always passes it; existing callers and fetchers still compile.

Added:

- Check a declaration on Canton without being an observer, through explicit disclosure.
  `cadf validate <base-url> --ledger --disclosure` checks each declaration as any party
  (`CADF_LEDGER_ACT_AS`, optionally `CADF_LEDGER_USER_ID`) on a participant connected to the same
  synchronizer: it submits one `CadfDeclaration_Check` per declaration with the archive's
  `created_event_blob` as a disclosed contract and compares the returned fields with the archive.
  `--ledger` alone still reads as the publisher or an observer. Library: `disclosureDeclarationFetcher`
  and `disclosureFetcherFromEnv` in `@fairmint/cadf/validate`. VERIFY "Check a declaration on Canton"
  gains route B with the exact request, and `docs/consuming.md` compares the two routes.
  - The served `synchronizer_id` (the creation synchronizer) goes on the disclosed contract only,
    never as the command's synchronizer. A check refused with it is retried once without it; a pass
    then carries a warning that the served synchronizer is stale.
  - The check exercises the choice through a released package pinned by package id
    (`CADF_CHECK_PACKAGES`, today cadf-declaration 0.2.0; `CADF_CHECK_PACKAGE_ID`,
    `cadfCheckTemplateId`; option `checkPackageId`), so a later or custom vetted upgrade cannot
    supply the result; a declaration created under 0.1.0 is exercised through it as a smart contract
    upgrade. The command names the template by package name (`CADF_DECLARATION_BY_NAME`) and pins
    the package with `packageIdSelectionPreference`, since Canton 3.x deprecates package-id template
    ids in commands. The exercised event must report the pinned package, or the lookup fails, which
    also catches a participant that ignores the preference.
  - Refusals are classified by the JSON API error's structured `code` (or, without one, a Canton
    error id at the start of its `cause`; `ledgerErrorCode`), never by text elsewhere in the body,
    which can echo request data.
  - Without a served `template_id` the ledger does not confirm the creation package, so the validator fails
    the declaration's package check (the discovery pin, or a released package) instead of passing
    it. Snapshots anchored before this release have no `template_id`: check them by route A.
  - A check package a participant of the check does not vet (normally the publisher's) is reported
    as a skipped, not-checked ledger check, since only the publisher can change it. Canton 3.x
    routing refuses it before submission with `INVALID_PRESCRIBED_SYNCHRONIZER_ID` (the served
    synchronizer) or `NO_SYNCHRONIZER_FOR_SUBMISSION` (none); those codes count only when the
    `cause` starts with Canton's message and gives the reason "Some packages are not known to all
    informees", a text match. `PACKAGE_NOT_VETTED_BY_RECIPIENTS`, raised only when vetting changes
    while a check is in flight, counts too. Any other form is a failed lookup.
- `CantonDeclarationLedger` records the create's `template_id` (package-id form) and
  `synchronizer_id` (`DeclarationRef.template_id`, `.synchronizer_id`); `PublishedSnapshot.templateId`
  and `.synchronizerId` carry them to the server; `MemoryLedger` reports them when configured
  (`MemoryLedgerOptions`).
- The validator knows cadf-declaration 0.2.0 (package id
  `f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85`), and in the observer check also
  compares a served `template_id` with the ledger's.
- `@fairmint/cadf/daml-js` is regenerated from cadf-declaration 0.2.0 and includes the check choice.

Daml package (versioned separately, [`daml/README.md`](daml/README.md)): **cadf-declaration 0.2.0**
adds the nonconsuming choice `CadfDeclaration_Check` (controller: any `checker` party; returns the
declaration; creates and archives nothing). Fields and `ensure` are unchanged, and it is a smart
contract upgrade of 0.1.0 (`dpm upgrade-check --both` passes; CI now checks it). A publisher that wants
its declarations checked this way vets 0.2.0 on its participant; so does each checker.

## 0.6.0

Changed (breaking):

- `ItemStore`: `add` keeps its own deep-frozen snapshot of each item, taken when it is added, so
  changing the caller's object afterwards changes nothing held. Held copies (`StoredItem` and its
  `raw`) are now frozen, and every read (`copiesOf`, `effective`, `unverified`, the items in
  `toJSON()`) returns frozen copies or fresh containers. Code that mutated a returned item throws a
  `TypeError` in strict mode and must copy it first. A value JSON text cannot carry is `invalid` and
  not held: a cycle, a function, a symbol or bigint, a non-finite number, a hole or `undefined` in an
  array, an accessor property, or an object that is not a plain object or array (a `Date`, `Map`,
  `Set` or class instance). So a held copy restores from `toJSON` / `fromJSON` with the same bytes.

Demo:

- The browser snippet on the Integrate tab uses `syncFeed`, so it re-checks unverified copies on
  each poll.
- The Reports tab wraps long keys and ids after their separators instead of overflowing.
- "Poll again" and "Read from start again" re-check every held copy that is not verified, as
  `syncFeed` does. A copy that failed on a methodology or archive fetch error is verified on the next
  run, its record is updated, and the step log and the run history say how many held copies were
  re-checked and now pass (on "Read from start again", the held copies received again count too).
- The page says it does not check Canton: a notice under the header whose link opens the on-ledger
  step, a qualified run outcome ("verified from the served data; not checked on Canton" for `ok`; a
  `warn` or `fail` run is never called verified) and Reports summary, a feed picker that says a feed
  declares Canton anchors (not checked here), a line under each snapshot's
  anchor values saying they were not checked against the ledger, and a "Check on Canton (not done by
  this page)" step on the "What a consumer does" tab that points to `cadf validate --ledger` for an
  observer party. A route for parties that are not observers (explicit disclosure) is planned.

## 0.5.0

Consumer and server fixes (same release):

- `ItemStore`: the same bytes added again as verified upgrade a held unverified copy
  (`AddResult.upgraded`), `unverified()` lists the copies to re-check, and an unverified correction or
  supersession target no longer retires a verified item. `syncFeed` re-checks unverified held copies
  each sync (`reverify`, default true; `SyncResult.upgraded`), so a failed archive or methodology fetch
  does not leave a valid item out for good.
- `ItemStore`: a page's `supersessions` entry no longer retires anything on its own. An item is
  retired only by a verified copy of a correction whose signed `replaces` names it; a supersession no
  such correction confirms is listed by `unconfirmedSupersessions()` and, per sync,
  `SyncResult.unconfirmedSupersessions`. `toJSON().supersessions` now holds the pages' entries only.
- `verifyArchive`: checks every archived item in full for the requested feed (id, correction,
  methodology, release and profile, as `verifyItem`, besides signature and inclusion) and binds it to
  the snapshot that holds it; a failure fails that snapshot. A document problem (another `feed_id` or
  date) now fails every binding, so `syncFeed`, re-verification included, no longer marks those items
  verified. It takes optional `methodologies` and `profiles`; `syncFeed` passes its own.
- `verifyItem`: an unknown profile reports `checks.profile.status` `skipped` (not `pass`) and does not
  fail the item.
- `hostFeeds`: two feeds that bundle one methodology name with different text are `503
  host_misconfigured`. `methodologyResponse` resolves a name across every feed (bundled or archived)
  and answers `503 host_misconfigured` when two feeds resolve it to different text.

Changed (breaking):

- Feed-scoped routes (SPEC 9: one publisher base URL can serve several feeds).
  Discovery, `/methodology/<name>` and `/keys/<key_id>` stay at the base URL, and discovery lists every
  feed; each feed's pages, Atom feed and archive move under its id: `/<feed_id>/feed.json`,
  `/<feed_id>/feed.atom`, `/<feed_id>/archive/<date>`. Consumers MUST take `feed_url`, `atom_url` and
  `archive_url_template` from discovery and not construct them; the table is the reference layout.
  `spec_version` stays `0.1`: the specification is a pre-1.0 draft, no document shape changes (only
  the URLs discovery lists). A publisher on 0.4 moves its feed routes under `/<feed_id>/` when it
  upgrades (for example `/cadf/<feed_id>/...`).
- `@fairmint/cadf/server`: the handlers take a `FeedHost` (`{ feeds: FeedServerContext[] }`; a single
  `FeedServerContext` is a host of one feed). `feedJsonResponse`, `feedAtomResponse` and
  `archiveResponse` take the feed id after the host and answer 404 `feed_not_found` for a feed the host
  does not serve; `discoveryResponse`, `methodologyResponse` and `keyResponse` answer for every feed.
  A host whose feeds disagree on base URL, network, publisher, observers or declaration package id,
  list a feed twice, or use the reserved feed ids `keys` or `methodology` answers 503
  `host_misconfigured`. `feedUrls(base, feedId)` takes the feed id; `publisherUrls(base)` builds the
  publisher-wide URLs. `buildDiscovery` takes `feeds: DiscoveryFeedInput[]`.
- The package has two runtime dependencies, `@noble/hashes` 2.4.0 and `@noble/curves` 2.4.0 (exact
  pins), for SHA-256 and Ed25519 in `core`, which no longer imports `node:crypto` or uses `Buffer`:
  randomness is `crypto.getRandomValues`. Where the platform offers native crypto (Node.js 22.3+,
  through `process.getBuiltinModule("node:crypto")`, resolved once and used only if it passes an
  RFC 8032 and SHA-256 known-answer test, so a FIPS-mode or partial `node:crypto` falls back to
  `@noble`), `core` hashes, signs and verifies with it and keeps publishers at native speed; elsewhere (browsers, workers) it uses
  `@noble`. Signatures and hashes are byte-identical on both paths (the test vectors are unchanged).
  Ed25519 verification is strict RFC 8032 (no ZIP-215 relaxations) on both: a native rejection is
  confirmed with `@noble`, and a native acceptance also requires a canonical, not small-order key.

Added:

- `@fairmint/cadf/consumer`, browser-safe: `discover` and `selectFeed`, `pollFeed` with a stored
  cursor (`start` first, `next` while `has_more`, `If-None-Match` on an idle poll), `verifyItem`
  (schema, id, signature under a discovery key valid at the record time, inclusion, methodology,
  release, profile), `verifyArchive` (roots rebuilt, revision chain, items bound to their archived
  snapshot), `ItemStore` (SPEC 3.1: replays skipped, conflicts and items with no canonical form
  flagged and never replaced, corrections applied, `toJSON`/`fromJSON`) and `syncFeed`. Every call takes
  an injectable `fetch`. See `docs/consuming.md`.
- `@fairmint/cadf/validate` exports the item and snapshot checks `validateFeed` runs, as pure
  functions (`itemIdErrors`, `correctionErrors`, `itemSignatureErrors`, `releaseProblems`,
  `methodologyErrors`, `snapshotRootErrors`, `snapshotChainErrors`, `itemDeclarationErrors`); the
  consumer runs the same ones. An archived snapshot that lists an item id twice now fails.
- `@fairmint/cadf/core` exports `randomBytes`.
- CI type-checks `consumer` and `core` without Node types (`tsconfig.browser.json`), bundles them for
  the browser with esbuild in the tests and from the packed tarball, and fails on any `node:` import.

## 0.4.0

Added:

- `@fairmint/cadf/daml-js`: the Daml JS bindings of the `cadf-declaration` 0.1.0 DAR (package id
  `16750394…f0789d`), generated by `dpm codegen-js` (`bun run daml-js`). Importing it registers
  `Cadf.Declaration:CadfDeclaration` with `@daml/types`, so tools that look templates up there
  (ledger explorers, for example) recognize declarations. `@daml/types` and
  `@mojotech/json-type-validation` are optional peer dependencies; nothing else changes for a consumer
  that does not import it.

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
