# Changelog

Changes to the `@fairmint/cadf` npm package. The Daml package (`cadf-declaration`) is versioned
separately: see [`daml/README.md`](daml/README.md).

Merges to `main` publish releases. A pull request that bumps `version` in `package.json` releases
that version and moves the notes under "Unreleased" to a heading for it. Any other merge that
changes what ships releases the next patch, and its notes stay under "Unreleased" until the next
bump; a merge of docs, the demo or tests alone releases nothing. The
`ts-v<version>` tag on a merge commit says which version shipped it.

## Unreleased

- `seriesProblems` also names a contradiction next to an item that fails its own checks, as `cadf validate` does.
- A reader and `cadf validate` limit what one response may hold to about 2 million JSON values, and a reader takes a feed page of at
  most 262,144 entries (more when `maxBodyBytes` allows more). One sync reads about 130,000 items (256 MiB of pages), then returns `complete: false`: sync again, as after `maxPages`.
- `cadf validate` names at most about 100 problems of one document, and stops reading a feed page after 1,000 items that are not valid.
- `cadf validate` says when it did not decode the created-event blobs of full-mode snapshots.
- The ledger check through disclosure says so when Canton 3.4 or 3.7 answers that the publisher's participant has not vetted the
  package, instead of failing with the ledger's error.

## 0.22.0

**Specification 0.6: a publisher can take a value back**, and some rules are simpler or fairer. A feed goes on with its id, its log
and its saved state, and the Daml contract is unchanged ([Migrating](#migrating-to-0220)).

### The standard

- **A correction can withdraw a value** without giving another: `withdrawn: true` in place of `value`. Readers then use the
  release before it, and a flow has a gap ([SPEC 8](spec/SPEC.md#8-corrections)).
- **An item that a correction adds states something new.** A value that another snapshot already released changes only through a
  correction that names it (S4).
- **S2 is gone**: a snapshot that comes late may state an older value than the one before it, as SPEC 3.1 already allowed. SPEC,
  VERIFY, the validator and the vectors now mean the same by a "new release", also in a correction, and S7 compares each release
  with the one before it as that stood then.
- **A value that a reader does not know** (a new `alg`, `mode` or `kind`) fails the entry that holds it and what depends on it, and
  no longer the whole document.
- **A methodology is found by its hash.** A copy beside the feed's `methodology_url` counts as well as the one at the item's URL, so a
  publisher can move to another base URL and keep its history.
- **Padding leaves are gone**: they gave a reader nothing. Every leaf is an item, and `tree_size` is their number.
- SPEC 13 says that a version before 1.0 may also correct a rule that turned out to be wrong.

### SDK and command line

- `cadf correct --withdraw`, `CorrectionRequest.withdraw` and `runCorrection(..., { withdraw: true })` withdraw a value.
- **A withdrawal is in `newlyEffective`**, with no `value`. `latest()`, `items()`, `latestBySeries` and `flowPeriods` leave it and what it took back
  out, and return `ValueItem`s. `withoutWithdrawn` does the same for a list of your own.
- `cadf export` writes a withdrawal as a row with an empty `value`, and lists what it took back in `--retired`. The
  [views for a warehouse](docs/data-platform-mapping.md#cadf_effective-the-rows-in-effect) changed with it, and `cadf_latest` now
  picks the newest release at its latest correction, as `latest()` does.
- A compacted state keeps the two newest older releases of each series, so that one is left when the other is withdrawn.
- **The publisher tries its signer before it writes to the ledger**: one more signature per snapshot. A signer that fails leaves
  nothing half done, and can be replaced.
- **An observer change that lands late** no longer stops a snapshot that was planned before it: the snapshot advances the
  declaration that the change made, and the server lists it so.
- `SyncResult.seriesProblems` also reports a problem that shows only when a snapshot missed earlier is read.
- **A publisher can hold its Canton party's key itself**, on a participant that someone else runs
  ([guide](docs/own-party-key.md)). `cadf serve` signs with `CADF_LEDGER_PARTY_SEED` after it checked every action of the
  transaction the participant prepared, and `cadf party` makes the key and the party. In code: `externalPartyLedger`,
  `createExternalParty`, `partyKeyFingerprint` and `SigningRefusedError` of `@fairmint/cadf/canton`. They need two optional peers,
  `@fairmint/canton-protocol` and `@canton-network/core-ledger-proto`, which the Docker image has.
- `DeclarationLedgerApi.submitAndWaitForTransaction` gets a second argument, the declaration the command must leave. An
  implementation that does not sign can ignore it.
- The demo names the asset when a feed has one metric for several assets, and describes each series by its own
  methodology entry.
- **New profile `market` 0.1** (draft, `general`): `market/volume_traded`, an asset's spot volume in dollars per trading venue
  and in total, for any asset class. First publisher: Canton Venues, gold and silver.

### Migrating to 0.22.0

- **Readers first.** 0.21 reads a 0.6 feed until the first withdrawal. From then on it refuses the whole archive of that snapshot: a reader
  that has the snapshot already goes on to show the withdrawn value, and one that has not gets none of its items. Upgrading
  puts both right, and the saved state carries over.
- **Readers in TypeScript:** `CadfItem.value` is optional, since a withdrawal has none. Drop the ids of
  `noLongerEffective` from your database: a withdrawal can take back more than the item it `replaces`. In a warehouse, let the `value` column be null and take the new views.
- **Publishers:** pin 0.22.0, and add a methodology version under a new name with `spec_version` `0.6`. Keep the feed id, the store and
  the log. Remove `padToTreeSize` (`PublisherConfig`) if you set it. A snapshot already published with padding does not verify under 0.6,
  and one still under way with padding has to be finished with 0.21 first.
- **Your own `Store`:** add `latestWithdrawal`, let `loadPreviousRelease` pass over withdrawn releases, and expect
  `saveObserverChange` while the next entry is already reserved. `CommitOutput` and the archive have no padding. Run `storeContract`.
- **Your own `PublicFeedReader`:** `PublishedSnapshot.paddingLeafHashes` is gone. `PublishedLogHead.observers` are those of the
  newest declaration, also when an observer change landed after the snapshot was planned; the server puts `history.previous`
  right itself.
- **Your own correction queue:** keep `withdraw` with the request.

## 0.21.0

**Specification 0.5: a feed outlives its format.** From this version on, a feed keeps its id and its log when it moves to
a later version, and a reader of 0.5 reads every later 0.x. To get there, 0.5 breaks with 0.4 once more
([Migrating](#migrating-to-0210)).

### The standard

- **Versions.** A later version of the same major only adds. A reader ignores the members it does not know, and still hashes
  and verifies them. `cadf_methodology` is gone: a methodology has the `spec_version`.
- **The asset is part of a series**, and of its item id: `<feed_id>:<metric>:<asset>:<dims>:<as_of>`. One feed can publish one
  metric for many assets with no dimension to tell them apart. Every methodology entry states its `asset`.
- **Late data can be published.** A correction can add a metric its snapshot left out, or put a new release in place of
  a held one. A snapshot that comes out of order is valid; order is a SHOULD.
- **A feed can name the one it continues**, and the one that continues it: `replaces` and `replaced_by` in discovery.
- **The profile `equity` is `equity-aggregate`**, which says what it holds. Its keys are `equity-aggregate/holders_count` and so on.
- **Dropped:** `trust`; the unused members of `evidence`; `supersessions` on feed pages, which `replaces` on the items
  already says.
- **Optional now:** `log_proof`, which a reader can compute from the log, and `padding_leaves` when there are none.
- `max_interval` takes months and years. `-0` is not a decimal. A publisher picks either signature algorithm.

### SDK and command line

- **A reader notices a value that changed with no correction**: `SyncResult.seriesProblems`. Both items stay usable and `ok`
  does not count it. `cadf export` lists it on stderr and exits 1.
- `runSnapshot` and `runCorrection` answer `exists` when that snapshot was complete already, so a change published with the
  same `as_of` is not lost in silence. The type is `SnapshotStatus`.
- A source can answer with an earlier level, or a flow that starts later than asked.
- `cadf validate` warns when a feed says nothing about how often it publishes, when snapshots came out of order, and about
  members it does not know, and fails a feed of another major. `cadf check` refuses an unknown member, which is usually a typo.
- A declaration on Canton can name any `specVersion` the validator reads, not only the one discovery names.
- `CADF_FEED_TOKEN` is the bearer token of a restricted feed, for `cadf validate` and `cadf export`.
- New exports: `findSeries`, `seriesKeyOf`, `assetText`, `unknownMembers`, `readsSpecVersion`. Gone:
  `seriesName`, `METHODOLOGY_FORMAT`, `Supersession`, and the store's `unconfirmedSupersessions`.
- A metric whose last release states a time far ahead is left out with a `release_time_ahead` warning, and the feed goes on.

### Contract and checks on Canton

The contract stays `cadf-declaration` 0.6.0, with its observers.

- A declaration names the specification version of its snapshot's methodology, which may differ from discovery's. The
  validator compares the two.
- A disclosure check that meets the publisher's next snapshot in flight tries again for a few seconds instead of failing.
- `DeclarationLedgerApi.getActiveContracts` gets `signatory`, the publisher. A client that streams can drop the contracts
  others signed as they arrive; `jsonApiLedger` does.
- The publisher and the checks are pinned to 0.6.0 whatever is released later. How a feed moves to a later version of the
  contract, and what to do about an observer that has not upgraded, is in
  [The history log](docs/history-log.md#an-observer-that-is-out-of-date).

### Publisher service

- `CADF_REPLACES`, and `replaces` in a feeds file. `CADF_UPDATE_POLICY` defaults to a sentence made of the schedule.

### Migrating to 0.21.0

- **Readers:** upgrade, and start with an empty state on the publisher's new feed: an older state is refused. In CSV output the
  `trust` column is gone and `asset_admin` follows `asset_id`, so write to a new file. A series key holds the asset.
- **Publishers:** start a new feed, for the last time: a new `feed_id` and an empty state directory. In the methodology, set
  `spec_version` to `0.5`, remove `cadf_methodology`, `trust` and the top-level `asset`, and give each entry its `asset`. Rename
  `equity/...` keys to `equity-aggregate/...` and the profile to `equity-aggregate/0.1`. Name the old feed in `CADF_REPLACES`, and
  keep serving it.
- **Your own `Store`:** series keys hold the asset (`<metric>:<asset>[:<dims>]`). Run `storeContract` against it.

## 0.20.0

**Stricter checks on Canton.** The format of a feed and the Daml contract are unchanged. If you run `cadf validate --ledger`,
or pass a ledger fetcher to `followFeed`, upgrade.

- **The declaration must be signed by the publisher.** The ledger fetchers read who signed a contract, and a check fails
  unless it is the publisher alone. Contracts of other parties are left out of the list of active declarations.
- **The declaration must come from a released `cadf-declaration` package** ([SPEC 15](spec/SPEC.md#15-reference-contract)).
  Another package that discovery pins is no longer enough.
- Its `specVersion` must be the one discovery names.
- **More than 200 active declarations.** The validator and `jsonApiLedger` read a list that the participant refuses over HTTP
  (413) through its WebSocket. Both take a `webSocketImpl`; the default is the runtime's own.
- The publisher's ledger client skips declarations that another party signed.
- A disclosure check refused because a participant has not vetted the package is reported as not checked, also with the code
  `PACKAGE_SELECTION_FAILED`, and names the party when the ledger does.
- **The docs say more exactly what a check on Canton shows**, and to whom ([Confirm it on Canton](docs/trust.md#confirm-it-on-canton)).

### Migrating

- **A ledger fetcher of your own** returns `signatories` with every declaration it returns, active or archived: the parties that
  signed it, as the ledger names them. Leave contracts the publisher did not sign out of `listActiveDeclarations`.
- **A `DeclarationLedgerApi` of your own** keeps `signatories` on the created events it returns. The publisher stops
  at an active declaration without them.

## 0.19.0

**Specification 0.4, with fewer restrictions.** A publisher decides how often it publishes and what a snapshot holds. A 0.3
reader refuses a 0.4 feed, and the other way round, so a publisher starts a new feed ([Migrating](#migrating-1)). The
Daml contract is unchanged.

### The standard

- **Publish whenever you want**: every minute, every month, or only when something changes. `as_of` is any instant in whole
  seconds, and item ids, archive URLs and command ids name that instant. It is exclusive: a snapshot of all of
  31 December has `as_of` `2027-01-01T00:00:00Z`.
- **Periods and value dates are instants too.** Periods of a series don't overlap, and may leave a gap.
- **Missing data for one metric doesn't hold up the others.** A snapshot can repeat a metric's last release or leave it out.
- **Release rules are optional**, and a schedule is any interval: `{ "every": "P1M", "from": "2027-01-01T00:00:00Z" }`.
  `lag_days` is `lag`, a duration. The parts that change a value are in [`spec/RULES.md`](spec/RULES.md).
- **Any** unit, dimension value, asset id scheme and network name. A `cip0056-instrument` asset names its `admin`.
- **New, all optional:** `meta` for members of your own; `source` in the methodology; `update_policy`, `max_interval` and
  `access` in discovery; the profile kind `general`, in place of `restricted`.
- **Dropped:** `release.schedule`, `privacy.visibility`, and discovery's `anchored` and `history`. Also optional now:
  `privacy`, `profile` on an extension key, `asset_class`, `atom_url` and `next_release_not_before`.
- **One bad archive no longer blocks a reader.** A log head is recorded once the log verifies; an archive, page or item that
  fails holds back only its own items.
- **[`GOVERNANCE.md`](GOVERNANCE.md) is shorter:** a change is a public pull request, open to comment until it merges, with no
  minimum period.

### Publisher service

- New variables: `CADF_EVERY` (default `P1D`), `CADF_UPDATE_POLICY`, `CADF_MAX_INTERVAL` and `CADF_ACCESS`, and the same members in
  a feeds file. `CADF_FEED_START` is a date or an instant.
- `/status` has `snapshots_behind` in place of `days_behind`.
- `cadf correct` takes an `as_of`; a date alone means its midnight UTC.

### SDK and command line

- `cadf validate --as-of <instant>` takes the place of `--date`. What a feed's points break in their release rule is now a
  failure, not a warning. The CSV columns `release_schedule` and `privacy_visibility` are gone, and `meta` is new.
- A source returns `null` when it has no value: that metric is held or left out, and the snapshot goes on.
- `PublisherConfig.schedule` takes the place of `feedStart`. `runJob(deps, now)` returns `through`, an instant. Previews need
  a `PreviewLog`, and `previewLead` (default `P7D`) takes the place of `previewDays`.
- `Store.listSnapshots` takes the place of `incompleteDates`. Error code `date_order` is `snapshot_order`, and the server
  answers `invalid_as_of` in place of `invalid_date`.
- `createTestFeed` takes `snapshots`, `start` and `every`; `publish()` takes the place of `publishDay()`.
- `examples/monthly.ts` is gone: a schedule says `P1M`.

### Migrating

- **Readers:** upgrade, and start with an empty state on the publisher's new feed. Read `as_of`, `value_as_of` and the
  periods as instants, and don't assume one snapshot a day.
- **Publishers:** a feed keeps its version. Start a new one: a new `feed_id` and an empty state directory.
  Write the methodology in the new format (`cadf_methodology` `0.3`): leave out the parts that are off,
  `quarter_start` is `{ "every": "P3M", "from": "2027-01-01T00:00:00Z" }`, and `daily` is no schedule. Keep serving the old
  feed.

### Also in this release

- **Docs.** The guides are split into shorter pages, with an index at [`docs/README.md`](docs/README.md): new are
  [What verification proves](docs/trust.md), [Deploy a publisher](docs/deploying.md),
  [Troubleshooting](docs/troubleshooting.md) with the error codes, and
  [Implement CADF in another language](docs/implementing.md). [`llms.txt`](llms.txt) is the map for coding agents.
- `storeContract` has a case for `ComputeOutput.frozen` (new in 0.16.0): a store of your own that keeps
  steps in columns must keep it too. The migration notes of 0.16.0 now say so.
- `@noble/curves` and `@noble/hashes` are updated to 2.5.1.

## 0.18.0

- **The publisher service is an image**, `ghcr.io/fairmint/cadf`, for amd64 and arm64: each npm release from this one on has
  its version as a tag, and `latest` is the newest ([Docker](docs/deploying.md#docker)). It no longer holds
  the build's own tools, which makes it about 230 MB smaller.
- **An [API reference](https://fairmint.github.io/cadf/api/)**, one page per entry point, built from the comments in the source.
- **Windows and macOS are tested on every change.** On Windows, a file that another program has open for a
  moment (a virus scanner, a backup) no longer fails the write of a state file: the rename is tried again for
  about a second.
- **`cadf serve` can anchor on an open local ledger.** A ledger with no authentication refuses a command
  that names no user: `CADF_LEDGER_USER_ID`, which `cadf validate --disclosure` already read, now sets it
  for `cadf serve` too, and `jsonApiLedger` takes `userId`. With a token, leave it out or give its user.
- **`--disclosure` works for a feed that serves no `synchronizer_id`.** Canton's JSON API refuses a
  disclosed contract without that member, so the check of such a feed failed, and so did the second try
  that tells a stale synchronizer from an archived declaration.
- `--disclosure` reports a declaration served with another contract's blob, or an altered one, as refused
  by the ledger, not as a failed lookup.
- `--disclosure` tries again without the served `synchronizer_id` also when the checker's participant is not
  connected to it, as after a move of the declaration. It reported a failed lookup.
- VERIFY route B says that the disclosed contract always names a `synchronizerId`, empty when the feed serves
  none, lists the codes with which Canton 3.4 refuses a wrong blob, and says that a participant that is not on
  the served synchronizer checks once more without it. All were found on a real ledger.
- Smaller fixes: `cadf validate` asks a host that is down again whatever the size of its error page; a body
  read without a stream is measured in bytes; `cadf check --sources` reports what it found also when the
  module's `close` hangs; a state directory whose name cannot be made durable is refused at every start, not
  only the first; a listed key with a `valid_until` before its `valid_from` is refused at the start; and on
  Windows and macOS `cadf export` refuses two file names that differ only in case.

### Migrating

Nothing to do.

## 0.17.0

One `cadf serve` can publish several feeds.

### Publisher service

- `cadf serve` publishes several feeds from one process under one base URL: `CADF_FEEDS` names a JSON
  file with each feed's methodology, sources, start date and what else is its own. Each feed has its own
  state directory and job, so one that fails or is stuck stops no other. A service without it runs as
  before, and one that gets a second feed keeps the first one's state where it is
  ([guide](docs/several-feeds.md)).
- `cadf check --feeds <file>` checks such a file, and `cadf correct`, `freeze`, `unfreeze` and `requests`
  take `--feed`. The check reads no key list (`retired_keys`) and no state directory, and does not
  compare the keys of the feeds, so a start can still refuse what it passed. New exports `startFeeds` and
  `feedsConfigFromEnv` from `@fairmint/cadf/service`.
- With several feeds, a sources module's `close` is also called after each call of its factory that failed,
  and the next call waits until it has ended. So the factory must open anew, in each call, what `close` ends:
  `pool = new Pool()`, not `pool ??= new Pool()` and not when the module is imported. After a `close` that
  never ends the factory is not called again before a restart; the runs of its feeds fail until then.
- A start with several feeds is refused when items of two feeds cite one methodology name, or would: when a
  feed's methodology has a name that another feed decided a day under, or `<name>.freeze-` and 12 hex digits,
  which an operator freeze can give another feed's (it cuts a longer name to 108 characters).
  `/methodology/<name>` serves one document. To tell, the start reads of each feed the corrections and
  the days that are not published, those before its start date too (every day, from a store without
  `Store.incompleteDates`), and the others only for a freeze or a methodology file that the state did not
  keep (version 0.14 or earlier).
- A start with several feeds is refused when a feed signs under a key id that another feed has too, unless
  each of the two lists the same entry for it. An entry that is not listed follows the feed's first
  publication, and discovery serves one for a key id. A key that both feeds only list is fine, with
  the same entry in both.
- A start with several feeds that waits for a feed's storage or signer logs an error every minute that names
  the feed. Nothing is served before each has answered. A feed that cannot start is logged at once, before the
  others have answered.
- `cadf serve` ends on SIGTERM or SIGINT during its start too, with exit code 0. As the first process of a
  container it did not hear the signal before it served.
- `/status` of several feeds repeats the `newest_published` it knew last of a feed whose storage fails or
  takes longer than two seconds (null when it knew none), and logs a warning, once a minute at most for one kind of error.
- A start is refused when a feed would have the state directory of another, or when a feed's directory or
  `CADF_STATE_DIR` is inside what a feed keeps in its own (`requests/`, `store/` and so on), also when that
  other feed is left out of this start and `service.json` or `service-feeds.json` there says where it is.
  So is one where two feeds have links to one `store/`, `requests/`, `keys/` or state file (one
  `archive/` or `methodologies/` is fine), or one has a link to a place inside what the other keeps, such as a
  `store/` or another `archive/` inside its `archive/`; where a `state_dir` is in the place of a file such as `service.json` in
  `CADF_STATE_DIR`; and where two directories that are not there yet differ only in case, Unicode form, or dots and spaces at the end.
  A `cadf serve` of one feed refuses the same.
- A start is refused when `service-feeds.json`, in `CADF_STATE_DIR` or in the directory of a feed of the
  start, names a feed and nothing of its state is there, such as when its volume is not mounted: it would
  start with an empty store. Mount or restore it, or remove the feed's entry from that file
  ([guide](docs/several-feeds.md)).

### Server

- On a `FeedHost` of several feeds, one feed whose reader fails or takes longer than two seconds no longer
  holds up discovery and `/keys/<key_id>`. It stays listed with what its reader said last, and with the keys
  it has now; keep the same contexts from one request to the next. The new optional
  `FeedServerContext.onRepeated` is told of it; `cadf serve` logs a warning. Requests that come while a read
  of a feed runs share that read, once the feed has answered ([Routes](docs/library.md#routes)).

### Migrating

Nothing to do, unless you changed the `feed_id` of a service and kept its `CADF_STATE_DIR`: the next change
of that kind needs a directory of its own.

## 0.16.0

The publisher refuses what readers would refuse for good, and a reader keeps the signing keys it knows.

### Specification (text revised 2026-12-22, `spec_version` stays 0.3)

- **Clarifications, no change to what is valid.** SPEC now states how a point's release rule parts
  apply, step by step (4.5), when a point is held and what it repeats after a correction (4.2, 8),
  the `next_release_not_before` formula with examples (4.1), what a series is and how asset ids are
  written (3.1, 3.4, 10), that a feed has at most one snapshot per UTC day and may skip days (3.3),
  that patterns match the whole string (1), what a feed serves before its first declaration (9) and
  what a validator does with a profile it does not know (11). A dated table lists the changes made
  under 0.3 (17).
- VERIFY states every check of an item that the reference validator makes: which items have `replaces`
  (step 2), the comparison with its methodology entry (step 7), with its archived snapshot (step 9), the
  release block (step 10) and the profile (step 11).
- VERIFY "Check the log" says what the reference tools do when a head changes while they read, which
  snapshots the feed's pages may leave out, that only the newest recorded head needs keeping, and that a
  long read may be accepted in batches of dates.
- VERIFY "Check a snapshot" says two more things the reference validator refuses: an archived snapshot that
  lists an item id twice, and a full-mode created-event blob served for a snapshot with a restricted item.
- VERIFY "Check the release rules" says how to tell a point's release from a hold, after a new
  methodology raised `lag_days` too, and what is checked when the last release was not read.
- VERIFY route A says that a `previous` declaration still active is a failure also for a reader that cannot
  list the active declarations.
- `TEMPLATE.md` says which kind a profile about single assets can use, how to choose a name that does
  not collide, and how to publish about many assets.
- SPEC 7 and VERIFY say that a key id names one public key for the life of the feed, and that a reader that
  keeps state refuses another one under it.
- New vectors: `points.json` (series that break or respect P1 to P6), `rules.json` (what a rule
  publishes from contributors) and `items.json` (ids with dimensions, leaf order, a full-mode
  snapshot, items to refuse by step). Cases in `flows.json` name the check that reports each problem
  (`checks`), and `vectors/README.md` describes every file.

### Consumer and validator

- `cadf validate` and `validateFeed` compare points with their release rule over consecutive
  snapshots (VERIFY P1 to P6): rounding, value date, release day, `never_decrease`, held values and
  `next_release_not_before`. New **warnings**; `ok`, the exit code and recorded heads do not change.
- New warnings for an `as_of` that is not `T23:59:59Z`, and for an `isin` or `cusip` asset id of
  another shape.
- New export `pointSeriesWarnings` from `@fairmint/cadf/validate`.
- `formatReport`, `cadf validate` and `cadf export` show control characters in a feed's text as `?`, so it
  cannot steer your terminal. `--json` and the exported rows are unchanged.
- `cadf validate`, `validateFeed` and `correctionErrors` refuse a `replaces` that names no item's id, such as
  one ending in `:r1`, as VERIFY says. New vector in `items.json`.
- **A reader remembers the signing keys it accepted items under** (`ItemStore.keys()`, `RecordedKey`). A
  discovery document that lists another key under one of those ids is refused: `syncFeed`, `followFeed` and
  `cadf export` read nothing and change nothing, and `cadf validate --state` fails (`keys`) and records no head
  (`ValidateOptions.recordedKeys`, `ValidationReport.keys`). Before, a host that controlled discovery for one sync
  could make a reader forget a correction for good.
  Keys are kept per feed, so one `ItemStore` can hold feeds of publishers that use the same key id. A state saved
  before 0.16 gets a key once every item held under its id verifies with it; until then `compact` keeps those items.
  `ItemStore.recordKeys` makes the same check for a store you fill yourself.
- A copy that fails for good under a key no item of the feed was accepted under yet settles its log entry only a week
  after the reader first read it from the archive, also when only the archive holds it. The state keeps that time per log entry
  (`PollState.failing`, `FailingEntry`), so it counts for a snapshot of any size.
- `cadf export` no longer cuts a last record without its line break off the `--out` file in a run that is refused or
  cannot read the feed. It cuts it once a sync succeeded.
  `jsonlFileSink` and `csvFileSink` cut it at the first `write`, not when they open the file.
- `ItemStore.compact({ keepDays })` and `cadf export --keep-days` make a reader's state smaller: old items
  keep their id and hash only. A feed of 20 items a day takes 9.1 MB after five years with 90 days kept, not 71 MB, and the
  reader still applies corrections and finds conflicts of dropped items
  ([what it keeps](docs/consuming-advanced.md#making-the-state-smaller)). Off by default. New: `ItemStore.effectiveIds`,
  `compactedIds`, `verifiedAnchors` and `hasVerified`.

### Publisher library and service

- The publisher refuses more that readers would refuse for good, before anything is decided or anchored:
  - A day whose clock is behind a flow's last release, or behind the release time a held item repeats
    (`ReleaseTooEarlyError`, new code `release_too_early`; retried). A snapshot decided while the clock ran
    ahead is not anchored before its time. `docs/operating.md`, "A release time far ahead", says what to do
    when that time is far off. The job still runs queued corrections when a day is refused for this.
    A release states the earlier of the local clock and the ledger's (when the ledger client tells the
    time), so a local clock up to 2 seconds ahead no longer puts it after its record time.
  - A methodology that changes the unit, kind or `series_start` of a released series, at every run and at
    the start of `cadf serve`. New export `assertSeriesKept` for your own start.
  - A methodology that breaks its schema or rules, also one built in code (the holdout rules of
    `checkMethodology` too: a wrong one could publish the wrong total), and an item that fails a
    reader's check of a single item (for example a methodology URL that is not one).
  - With the new optional `PublisherConfig.profiles`, a methodology that breaks its profile's rules. Your
    profiles are added to the bundled ones, which always apply.
  - A flow's correction that version 0.14 or earlier decided too early and did not submit.
  - A day that 0.15 or earlier decided, and did not submit, with a flow released before its last release (the
    clock was behind), or with a held value that was corrected since. It is finished instead when a later day is in the log, since it could not be decided again.
  - A flow's correction that would have to wait more than a day for a release time that is itself wrong
    (`correction_refused`; it waited before, and no other series of its date could be corrected).
  - A correction while any later day is decided and not published, and any snapshot while another one
    holds a log entry it has not anchored (`LogEntryHeldError`; retried).
  - A day while an earlier day decided with items is not in the feed's log (`LogEntryHeldError`; retried),
    also when 0.15 decided the later day already. After a ledger outage, a host that called `runSnapshot`
    for the newest day only could record a held item before the release it repeats.
- `runJob` and `runThrough` finish a day that has its log entry before the other days. When an earlier day was
  decided and not in the log, they stopped at that one, which waits for the entry to be anchored, on every run.
- A flow is computed again when an earlier day was released between the day's compute and decide steps (a
  skipped day run late, or `feedStart` lowered). The saved amount covered the earlier day's period too, so
  that period was published twice.
- `runJob` finishes a day that is anchored and not published before any correction, also when the clock was
  set back over midnight.
- A correction that waits for its own release time no longer holds back the other requests.
- `methodologyWithHash` also finds the freezes of a day decided before the clock was set back, when a freeze
  was changed after that; the day could never be finished. A snapshot now saves what its methodology freezes
  with its values (`ComputeOutput.frozen`), and `JobDeps.methodologyFor` gets it as a second argument, which
  your own function may ignore.

### Migrating

No document that follows the specification is refused, and none that was refused is accepted.

**Whoever publishes**

- An alert on `release_too_early` means a wrong clock. A feed that holds items with a release time still
  to come stops at the next day until that time is corrected; those items failed validation before too.
- A feed that already changed the unit of a series it holds stops at the next day until the file has the
  unit of the last release (of its correction, once that is anchored), or a new key; readers refuse that
  series already (VERIFY S9). After a correction that changed the unit, validators report the series once
  more on its next day in the corrected unit; a new key avoids that.
- A methodology that breaks its schema or its rules now stops the feed, with `methodology_invalid`.
  `cadf check` lists what is wrong.
- A store of your own that keeps steps in columns needs a place for the compute step's optional `frozen`.
  One that drops it, and compares what it saved with what it is given, refuses to save the same step again.
- A host that calls `runSnapshot` itself must finish a day that was decided and then failed before it runs
  a later one, as `runThrough` and `runJob` do.
- A host that corrects a flow under a methodology that made it a point now gets `methodology_invalid`, not
  `correction_refused`.

**Whoever reads or validates**

- A saved state or `--state` file without keys still loads, and gets them on the next run. If a publisher did
  list another key under a used key id, its readers now refuse the feed until they start with a new state.
- A feed whose points break their rule now shows warnings. A monitor that alerts on any warning, not on `ok`,
  will see them.

## 0.15.0

This release makes the package safer to run and easier to start with. No document changes: `spec_version`
stays `0.3`, the contract stays `cadf-declaration` 0.6.0, and feeds and readers of 0.14 work with it.
**Read "Migrating" before you upgrade a `cadf serve`.**

### Migrating

**Whoever runs `cadf serve`**

- **The store moves.** The first write of this version moves `<state>/store.json` into
  `<state>/store/`. The old file stays and is not updated: do not go back to 0.14 with it, because
  it would miss what was published since. Back up the state directory before you upgrade.
- **A start can now be refused.** Run `cadf check` first, with your profile. A feed whose signing
  key was changed before must list the old key in `CADF_RETIRED_KEYS`; the error prints the entry.
  0.14 kept no public keys, so the entry has a placeholder at first. Start once with the old seed:
  that saves the old public key, also when the start is refused. Then start with the new seed again,
  and the error prints the complete entry.
- **Sources time out after 5 minutes** in `cadf serve`. Set `CADF_SOURCE_TIMEOUT_SECONDS` for slower
  ones (0 for no limit). `runJob` keeps its default: no limit.
- **One process per state directory**, also during a deploy: stop the old instance, then start the
  new one.
- Objects a `MemoryFeedReader` or `servedLog` returns are shared between requests: do not write to
  them.

**Whoever runs the publisher library**

- Nothing to change for a feed that runs today. Every new interface member is optional, and saved
  steps from earlier versions load and resume.
- A new day costs one more `ArchiveWriter.put` (the methodology, idempotent), two more
  `LedgerClient.activeDeclarations`, and a few more store reads. A `put` that refuses different
  bytes should throw `ArchiveConflictError`, an error of that name, or be readable through the
  optional `ArchiveWriter.get`.
- A store that compares or validates saved steps must accept the `log` step's optional `mode` and
  `signing_key_id`. `storeContract` checks this.
- An empty or old store is refused while its feed has an active declaration with a log. To start a
  new log on purpose, archive that declaration first (docs/operating.md, "Restoring the store").
- `AlertSink.failed` receives a `SnapshotWarning` when the sink has no `warning` method.
- The input label of `fixtureSource` and `dailySumSource` holds the series key when the metric has
  dimensions; without dimensions it is unchanged. Labels appear only in the stored inputs.
- Some error messages changed. Match `code`, not the text.

**Readers and validators**

- Saved states, stores and head files load as they are. The first sync that receives items after the
  upgrade compares the whole log with the store, so it may read archives again for items an earlier
  version dropped, and list them in `unserved`.
- Requests are tried up to three times by default; pass `retries: 0` if your `fetch` or `HttpClient`
  already retries. A custom `HttpClient` is not retried by the package.
- `SyncResult`, `SnapshotVerification` and `FollowedFeed` have new required members: add them to
  values you build by hand in tests.
- `SyncEvent` has a new type, `recovered`; `log` and `archive` events can come more than once for
  one sync, and `request`/`response` once per try.
- With a route A `ledger`, an idle sync now makes one ledger read; pass `checkIdleHead: false` for
  none.
- Code that compares the last line of `formatReport` with `RESULT: PASS` exactly must accept the
  text after it. `ok` and the exit code are unchanged.
- `validateFeed` with `since: "start"` can fail a feed that passed before, when its pages leave out
  snapshots its log lists. A correction that changes a series' unit fails too, with any `since`.
- `cadf --help` lists the commands. The options of `validate` are in `cadf validate --help`.
- Code that reads the first line of the text report of `cadf validate` finds the versions there;
  `cadf validate <target>` is the second line. `--json` is unchanged.

### Consumer and validator

Fixed:

- `ItemStore`: signed pending items no longer count towards the store-wide limit of 1,000 unverified
  copies, so a long first read that was held back does not lose items. Only rejected and unsigned
  copies are limited in all.
- `syncFeed`, `followFeed`, `verifyLog` and `validateFeed`: a snapshot published while they run is
  no failure. The log, and archives read before it, are read again, a few times. Each log read must
  extend all those read before it, so a host cannot swap in another history half way.
- A bad `onEvent` handler during a request is not reported as a network failure, and is not retried.
- `validateFeed`: a feed that has published nothing passes when its log answers 404; with an item
  served or a recorded head it still fails.
- Duplicate checks on arrays (`uniqueItems`, archived items, page order) take linear time.
- A snapshot with very many padding leaves (130,000, for example) no longer makes `validateFeed`,
  `verifyArchive` and `syncFeed` throw a `RangeError`, nor does a page with very many entries or a log
  with very many entries of one date.
- A page with very many `supersessions` no longer blocks a sync for seconds. Nothing signs them, so
  `ItemStore` keeps the newest 1,000 that no verified correction confirms, where it kept every one.
- `validateFeed` and `flowSeriesProblems` fail a correction that gives its series another unit or kind
  than the item it replaces (S9). VERIFY S9 now states this, and `vectors/flows.json` has a case.
- A methodology document is checked once for all the items that cite it, not once per item.

Added:

- `SyncResult.ok`, `blocked`, `pending`, `rejected`, `conflicted`, `stale`, `recovered` and
  `unserved`; `FollowedFeed.problems()`; `ItemStore.verified()`.
- Items the feed's pages leave out are found through the log, taken from the archive and listed in
  `recovered` and `unserved`. What the archive cannot give yet is held pending or named in `blocked`,
  and tried again on every sync (`PollState.unresolved`). `validateFeed` with `since: "start"` fails
  such a feed. An item the host altered in the pages, or in the pages and in the archive, or one that
  fails under the keys discovery lists later, is read again in the same way, also when its methodology
  is down by then or the host shows an older log beside those keys; one the publisher itself signed
  with a mistake is `rejected`, and holds back nothing.
- A sync that receives nothing sets `stale` when the recorded log lists a snapshot the pages have not
  served. It also looks up the recorded head when `ledger` reads archived declarations, and sets
  `stale` when the feed moved on (`checkIdleHead`; off by default for the disclosure check).
- `expect: { partyId, network }` on `followFeed` and `validateFeed`. `followFeed` keeps the
  publisher of its first sync in the state (`FollowState.publisher`) and refuses another.
- Retries: `retries`, `maxRetryDelayMs`, `ConsumerError.retryAfterMs` and `cause`; `maxBodyBytes`,
  `maxLogPages`, `concurrency`. `fetchHttpClient` takes `fetch`, `signal`, `retries`,
  `maxRetryDelayMs`, `maxBodyBytes` and `redirect`.
- `validateFeed` takes `signal` (it throws, and records nothing), `fetch` and `maxLogPages`; the
  JSON API and disclosure fetchers take `signal`, and `DeclarationContext` carries it.
- `ValidationReport.coverage`, `reachable`, `version` and `spec_version`. The result line says what
  was checked: `RESULT: PASS (1 of 60 snapshots checked; use --since start for all)`.
- `advanceRecordedHead`.
- Clearer errors: the cause of a failed request, a web page answered instead of JSON, a base URL
  with no scheme, and the feeds discovery lists when the one asked for is not there.

Changed:

- Archives are read 6 at a time, and a long read is accepted 24 dates at a time: a failure holds
  back its batch and the later ones, not the dates before.
- `SyncResult.heads` and `ValidationReport.heads` keep one head per feed, the newest verified one,
  and the consistency route is asked once per run.

### Command line

Fixed:

- `cadf` runs through a link of any name to `dist/cli.js`, and no longer runs when another program
  named `cli.js` imports it.
- A closed pipe (`cadf validate ... | head`) ends the command quietly with exit code 141, and a full
  disk with a message, not with a stack trace.
- `cadf validate --state` follows a link and writes the file it names. It put a file in place of the
  link, so heads meant for another volume were not kept there.
- `jsonlFileSink` refuses a file that holds one line of something else without a line break. It
  took the line for the torn end of a row and emptied the file.

Added:

- `cadf export <base-url>`: a feed's verified items as JSONL, CSV or a table, on stdout or in a file
  (`--out`), with `--state`, `--latest`, `--retired`, `--party`, `--network`, `--cns`, `--ledger`
  and limits. Only effective items are written; a run that was stopped can repeat rows on stdout and
  never skips one. Exit codes: 0 all verified, 1 items held back or refused, 2 usage or an
  unwritable file, 3 the feed could not be read, 141 a closed pipe. See docs/cli.md.
- `cadf validate`: `--party`, `--network`, `--timeout`, `--max-log-pages` and `--min-items`. The
  text report starts with the versions of `cadf` and of the specification.
- `cadf --version` (`-V`), `cadf help [command]` and `cadf <command> --help`, which explains every
  option, the exit codes and the environment variables.
- docs/cli.md, the reference of every command. docs/data-platform-mapping.md starts from `cadf
  export`, has the `cadf_item` table definition, views in standard SQL (`cadf_effective`,
  `cadf_metric_value`, `cadf_flow_period`, `cadf_latest`), and the way in from pandas and DuckDB.

Changed:

- A mistake on the command line prints one message and where the help is, not the whole usage text.
- A base URL without `http://` or `https://` is a usage error (exit 2, with a suggestion) in `cadf
  validate`; it was a failed check (exit 1).
- An option with an empty value (`--feed ""`, an unset variable) is a usage error.
- `cadf validate --state` refuses the state file of `cadf export`, which it would have overwritten.
- `csvFileSink` and `jsonlFileSink` wait until the rows, those an earlier process left and the
  name of the file are on the disk, and refuse a path that is not a regular file.

### Publisher library

Fixed:

- A correction request without an id never gets one that the host gave another request.
- `cadf validate` ends at its deadline and at an abort also when a `fetch` of your own ignores the signal.
- A correction that was published when the job stopped before `CorrectionQueue.complete` is reported
  done by the next run, also when a freeze or a new methodology file came in between. It was
  recorded as failed.
- An observer change whose reply was lost is recorded by the next run also when the observers were
  set back or changed again in between. Setting them back stopped the feed for good
  (`ledger_head_inactive`).
- `runCorrection` throws `LogEntryHeldError` while a later day is decided and not in the log yet. That
  day may repeat the value from before the correction, and readers refused a flow recorded in the
  wrong order. `runJob` always finished the day first.
- A flow is corrected only once the clock reads later than the `released_at` of the item it
  replaces. A correction released no later (a clock that ran ahead before, or behind now) made
  readers refuse the feed from there on. `runCorrection` throws `CorrectionTooEarlyError`
  (`correction_too_early`) with no revision opened; the job keeps the request and tries it again,
  and the days and other requests go on (so `CorrectionQueue.running` can return several).
- A correction anchored but not published is finished before any later day, also when its request is
  lost, and is never reported to the queue as failed. Readers listed it as left out by the host. If
  it cannot be finished, the days wait, unless a later one is published already.
- Each signature is checked with the signer's own public key before it is saved or archived
  (`SignatureInvalidError`, `signature_invalid`). A faulty signer broke the feed for good. A signer
  whose `publicKey()` fails is not checked.
- A flow's item is no longer corrected once a new methodology made its metric a point: readers
  refuse a correction with another period.
- A day is finished also when the base URL changed after its archive object was written and before
  the step was saved. The archive's `methodology_url` is the one the signed items name; a rebuilt
  object with the new URL was refused on every run (`archive_conflict`).
- `parseSigningKeys` refuses a `valid_from` or `valid_until` that no calendar has
  (`2026-11-31T00:00:00Z`). Readers refuse every item under such a key.

Added:

- `CADF_ERROR_CODES` and `CadfErrorCode`: every error the publisher, the runtime and the Canton
  ledger client make carries a stable `code` that holds no value. `errorContext(error)` also gives
  the `step`, `source` and `series` where a run failed; an error a source throws keeps its class and
  message. docs/operating.md, "Error codes", says what to do about each. A ledger outage is
  `ledger_unavailable`.
- `logAlertSink` logs a failure's code, step, source and series beside its class name.
  `logAlertSink(log, { errorDetail: true })` also logs messages, causes and waiting reasons
  (restricted output). `errorLogFields(error, options)` is the same for your own sink.
  `AlertSink.warning` (optional) receives a published snapshot's problems, and `AlertSink.waiting`
  gets the error as a third argument.
- `PublisherConfig.sourceTimeoutMs` (off by default) fails a day whose source does not answer.
  `ComputeRequest.signal` tells the source to stop.
- `JobDeps.signal` and `PublisherContext.signal` stop a run between days and before each step, never
  during a ledger write (`JobResult.stopped`).
- `ComputeRequest.dimensions` and `.asset`: which series a source is asked for. `fixtureSource` and
  `dailySumSource` pass them to the lookup as an additional last argument.
- `effectiveMethodologyAt(store, base, { includeCurrent: true })`: a freeze made after a day's
  cutoff can unblock that day. `methodologyWithHash(store, base, earlier)` also resolves earlier
  methodology files.
- `assertMethodologyName`, `archiveMethodologyKey`, and `checkMethodologyProfiles`, which checks a
  methodology against its profiles' rules and returns `{ errors, warnings }`.
- `MemoryCorrectionQueue`, a `CorrectionQueue` in memory. `MemoryFreezeStore` takes the records of
  an earlier one.
- `storeContract` and `archiveContract` in `@fairmint/cadf/testing`: the cases a `Store` and an
  `ArchiveWriter` must pass, for any test runner.
- `LedgerClient.now` and `DeclarationLedgerApi.now` (optional): the ledger's time, for the clock
  check below.

Changed:

- The methodology is archived just before the first decision under it is saved. A file edited in
  place under its old name is refused (`methodology_name_reused`) before anything is decided, and
  `methodologyText` serves the published text of such a name.
- The `log` step saves the publication mode and the signing key id, and a resumed run uses them. A
  resume with another signing key is refused with the id of the key to restore.
- A run is refused (`store_behind_ledger`) when the feed's active declaration commits to more log
  entries than the store holds: a restored old copy, or an empty store.
- When the ledger client reports its time, a local clock more than 2 seconds ahead stops a day
  before its sources are asked, and again before it is decided (`clock_skew`). A `released_at` after the record time is alerted
  (`released_after_record`).
- `published_at` never goes before the newest published snapshot's; a move of more than a minute is
  alerted (`published_at_moved`).
- A source's malformed answer is refused in words that name the source and the series.
- A correction already decided finishes under the methodology it was decided with, as a day does.

### Publisher service

Fixed:

- `cadf serve` answers 405 to `TRACE` and other methods and 400 to `*`, where it logged a failure
  and answered 500; `/healthz` takes a query; a `HEAD` answer has no body framing of its own.
- An empty archive file is an interrupted write, not a conflict, and a conflict names the file.
- `cadf serve` refuses a `CADF_FEED_START` that no calendar has (`2027-02-30`); every run failed.
- A log line that cannot be written (a full disk) no longer ends `cadf serve`. It says so on stderr
  and logs again when it can.

Added:

- `@fairmint/cadf/service`: `startService`, `serviceConfigFromEnv`, `FileStore`, `FileArchive`,
  `FileFreezeStore`, `FileCorrectionQueue`, `StoreChangedError`, `SERVICE_ENV`,
  `DEFAULT_SOURCE_TIMEOUT_SECONDS` and their types. `startService` takes a `signer`, `storage` (a
  store with its reader), `archive`, `ledger`, `sources`, `alerts`, `corrections`, `freezes`,
  `configuredKeys` and a `clock` of the host's.
- `jsonApiLedger` and `JsonApiLedgerError` in `@fairmint/cadf/canton`. It tells the ledger's time
  from the `Date` header, so a local clock that runs ahead stops a day before it is decided.
- `cadf check`: checks a methodology against its profile, its sources (`--sources`) and the version
  it replaces (`--previous`) before anything is published.
- `cadf correct`, `cadf freeze`, `cadf unfreeze` and `cadf requests` for a running `cadf serve`.
  They leave a request in the state directory, which the service takes up at its next sweep.
- `GET /status`: when the last run was and how it ended, the newest published date, the days behind.
- `CADF_PROFILES`, `CADF_RETIRED_KEYS`, `CADF_SOURCE_TIMEOUT_SECONDS`, `CADF_LOG_ERROR_DETAIL`.
- The sources module may export an async factory, and `close`, which is also called when the start
  fails.
- `SnapshotLister.version()` (optional) and `MemoryStore.version()`: a reader over a lister that has
  it reads the snapshots once per write.
- `examples/kms-signer.ts` (tested with a stand-in client, not against a live KMS) and
  `examples/monthly.ts`.
- The Docker image checks `/healthz` and has `cadf` on its path.

Changed:

- The feed server reads the store once per write and keeps the log's subtree hashes: a first sync of
  180 days went from 17.5 s to 2.4 s, and of 365 days from 70 s to 6 s; requests no longer slow down
  with every day kept.
- `FileStore` keeps one file per snapshot and a small index, synced to the disk, in place of one
  `store.json` rewritten at every step. It refuses a write when another process changed the files.
- `cadf serve` checks more at its start and refuses to serve: a methodology that breaks its profile,
  a name already published with other content, a signing key that published items, or signed ones
  not published yet, still need, and a listed key that is not the one that signed them, is listed
  twice, has a time no calendar has, or contradicts the signer (also with a `valid_from` still to
  come), and a key no reader accepts, listed or the signer's own.
- A freeze also covers a day that is stuck, and a day decided under an earlier methodology file
  finishes under it: the service keeps every text it was started with.
- On SIGTERM the service asks the run to stop, and waits 8 seconds at most for it and for the sources
  module's `close`.
- The example publishes a commodity under a profile of its own, not widgets under `equity/0.1`.

### Demo site and docs

Fixed:

- The demo says "No items yet" for a feed that has published nothing, in place of a green "0 items
  verified".
- On a small screen every option of the demo's Code tab can be reached; the metric cards show
  keyboard focus.
- A change of the packaged example service alone (`examples/publisher-service/`) is released at once;
  it waited for the next release.

Added:

- The demo site opens on a built-in "Sample feed (synthetic)", published and signed in the browser
  by `createTestFeed`. The live DevNet example (`?feed=example`) and any URL are one click away; the
  page never switches between them on its own.
- On the sample feed, "Tamper with an item" shows a failed check that leaves the value as it was,
  and "Publish a correction" shows a corrected value that leads back to the item it replaced.
- A notice says when a sync holds values back, and why, or when a feed's pages left items out.
- A shorter README whose first example runs, and three new pages: `docs/library.md` (publishing from your own code),
  `docs/compatibility.md` (which versions work together) and `docs/cli.md`.
- `docs/concepts.md`: what CADF is for, how one number travels, what verification proves and does
  not prove, and a glossary.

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
([Operating](docs/history-log.md#retiring-a-release-that-is-not-an-upgrade)).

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
