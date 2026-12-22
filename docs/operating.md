# Operating a CADF feed

This page is informative. It explains, in plain words, how a CADF feed runs day to day: where it
is served, what a snapshot holds, when a number may change, and what an operator can and cannot do. The rules
themselves are in the specification ([`spec/SPEC.md`](../spec/SPEC.md)) and in how to check them
([`spec/VERIFY.md`](../spec/VERIFY.md)). Where this page and the specification differ, the
specification wins.

The examples use the illustrative methodology
[`spec/examples/methodology.json`](../spec/examples/methodology.json): the `equity` profile keys
`equity/valuation_usd` and `equity/holders_count` (points) and `equity/shares_issued` (a flow), and
extension keys under `example.com/`.

To run a feed, see [Run a publisher](publishing.md): `cadf serve` wires the pieces below from the
environment. For an introduction, see [CADF in one page](concepts.md).

## Routes

One base URL can serve several feeds of the same publisher
([SPEC 9](../spec/SPEC.md#9-documents-and-routes)). What belongs to the publisher is served once,
at the base URL; what belongs to one feed is under that feed's id. The reference server
(`@fairmint/cadf/server`) serves them all from a `FeedHost` (every feed's `FeedServerContext`; a
single context is a host of one feed) on any Fetch API runtime:

<!-- prelude
import type { FeedHost } from "@fairmint/cadf/server";
declare const host: FeedHost;
-->
```ts
import { createFeedHandler } from "@fairmint/cadf/server";

// Served under https://example.com/cadf
export default { fetch: createFeedHandler(host, { basePath: "/cadf" }) };
```

`createFeedHandler` answers GET and HEAD (405 otherwise), checks request syntax, answers 404
`not_found` for any other path, and turns every refusal into a `{ "error", "message" }` JSON body
with its status. With `{ cors: true }` it also lets browsers on any origin read the feed (it allows
any origin, exposes `ETag` and answers the `OPTIONS` preflight of a conditional GET); leave it off
when the host or a CDN sets CORS itself. A framework that falls through to its own routes calls
`routeFeedRequest(host, { path, query, ifNoneMatch })` instead, which answers `null` for a path
that is not a feed route. Each route is also a handler a host can call itself; the last argument is
the request's `If-None-Match` header (`request.headers.get("if-none-match")`):

| Route | Scope | Handler |
| --- | --- | --- |
| `/.well-known/canton-asset-feed.json` | Publisher: lists every feed and every signing key | `discoveryResponse(host, ifNoneMatch)` |
| `/methodology/<name>` | Publisher | `methodologyResponse(host, name, ifNoneMatch)` |
| `/keys/<key_id>` | Publisher | `keyResponse(host, keyId, ifNoneMatch)` |
| `/<feed_id>/feed.json?since=&limit=` | One feed | `feedJsonResponse(host, feedId, query, ifNoneMatch)` |
| `/<feed_id>/feed.atom?since=&limit=` | One feed | `feedAtomResponse(host, feedId, query, ifNoneMatch)` |
| `/<feed_id>/archive/<date>` | One feed | `archiveResponse(host, feedId, date, ifNoneMatch)` |
| `/<feed_id>/log?start=&limit=` | One feed | `logResponse(host, feedId, query, ifNoneMatch)` |
| `/<feed_id>/log/consistency?from=` | One feed | `logConsistencyResponse(host, feedId, from, ifNoneMatch)` |

A handler throws `FeedHttpError`; `feedErrorResponse(error)` maps it to the same JSON body. A
malformed request is a 400: `invalid_date` (an archive date that is not a calendar date),
`invalid_cursor`, `invalid_limit` (not an integer from 1 to `MAX_PAGE_SIZE`, or to
`MAX_LOG_PAGE_SIZE` for a log page), `invalid_start` (a log page past the log), `invalid_from` (a
consistency size not from 1 to the head's), or, from the router, `invalid_path` (a malformed
percent-encoding or methodology name). `parseFeedQuery`, `parseLogQuery` and `isMethodologyName`
are the router's checks, for a host that validates with its own schema.

A feed-scoped handler answers 404 `feed_not_found` for a feed id the host does not serve. Every
feed of a host shares its base URL, network, publisher, observers and declaration package id; a
host whose feeds disagree, list a feed twice, use the reserved feed ids `keys` or `methodology`,
list one signing key id with different content, or configure a `pageSize` outside 1 to
`MAX_PAGE_SIZE` or a `settleSeconds` that is not a finite number of 0 or more answers 503
`host_misconfigured` on every route. `feedUrls(base, feedId)` and `publisherUrls(base)` build the
URLs, so the publisher's `methodologyUrl` and the discovery document agree.

On a host of several feeds, one feed whose reader fails or takes longer than two seconds does not hold up
`/.well-known/canton-asset-feed.json` and `/keys/<key_id>`, and is not left out of them: they repeat what
its reader said last. The keys come from `activeKey()` and the configuration at every request, so a new
key is listed at once, with the feed's start as its `valid_from` until the reader says when it first
signed. The feed's context remembers what the reader said, so keep the same contexts from one request to
the next, and give them an `onRepeated(error)` that logs the error's class: nothing else tells that an
answer is old. Requests that come while a read of the feed runs wait for that one, so a slow storage gets
one read at a time. Another begins beside one that has not ended after a minute, then after two, four and
so on up to ten, so give your queries a time limit. A feed whose reader has not answered yet, and a host
of one feed, have nothing to repeat: each request reads for itself, waits for the reader, and fails when
it does. `/methodology/<name>` repeats nothing: it asks each feed's archive in turn, and waits for it.

A consumer never builds these paths itself: it reads the discovery document and takes each feed's
`feed_url`, `atom_url` and `archive_url_template` from it ([Consuming a CADF feed](consuming.md)).
Adding a second feed is therefore invisible to existing consumers.

## Metrics are configuration

Which metrics a feed publishes, and their release rules, are the publisher's methodology file
([SPEC 10](../spec/SPEC.md#10-methodology)). Adding, removing or retuning a metric is a new
methodology file with a new name, not a code change. Each version is served at
`/methodology/<name>`, and its SHA-256 is in every item and every declaration that used it, so a
change is always visible.

## How the feed works

The feed publishes one **snapshot** per UTC day. A snapshot holds one **item** per released metric
(and per dimension set, for a metric with dimensions). Each snapshot is committed on Canton as the
Merkle root of its items, and each item is signed ([SPEC 5](../spec/SPEC.md#5-commitment),
[6](../spec/SPEC.md#6-declaration-and-anchor), [7](../spec/SPEC.md#7-signatures)).

Every metric is a **point** or a **flow**, as its methodology entry says (`kind`,
[SPEC 3.3](../spec/SPEC.md#33-points-and-flows)). A point is a level at the day's cutoff, such as
holders at the end of the day. A flow is an amount over a period, such as shares issued during it;
its items carry `period_start` and `period_end`. The rules below are for points;
[Flows](#flows) says how a flow differs.

Every day the feed job computes the true value of each metric it needs. The reference publisher
skips a day before a metric's `series_start`, and a frozen metric unless another metric reads it as
its holdout's `threshold_by`; a skipped metric has no stored true value, inputs or contributors for
that day ([VERIFY, "Recompute a value"](../spec/VERIFY.md#recompute-a-value)). Each metric's
**release rule** then decides whether the published number may change that day:

- On a day the schedule does not allow a release, or while the metric is frozen, the item is
  **held**: it repeats the last released number unchanged, with that release's `value_as_of` and
  `released_at` ([SPEC 4.2](../spec/SPEC.md#42-held-values)).
- On a release day a rule part can still keep the number: `never_decrease` keeps it when the new
  value is lower, and an unmet `min_contributors` keeps it until enough contributors changed. That
  is still a release: `value_as_of` and `released_at` advance while the number stays the same, so
  `value_as_of` does not reveal that a rule fired.

A reader reads the `release` block
([SPEC 4.1](../spec/SPEC.md#41-the-release-block)):

- `release.value_as_of` is the day whose data the number describes;
- `release.released_at` is when that number was released;
- `release.next_release_not_before` is the earliest day the next scheduled release can appear, or `null`
  while the metric is frozen. A correction, or a new methodology with another schedule, can change
  the number sooner.

A flat line with an old `value_as_of` means "not released since", not "no activity".
`privacy.suppression` on each item names the rule parts that apply to it
([SPEC 4.3](../spec/SPEC.md#43-rule-names-in-privacysuppression)), for example `daily` for a
daily count, or
`quarter_start; round_down-100000000; never_decrease; large_change_holdout; max_share-0.3` for a
quarterly total. The parameters behind each part are in the methodology. How the parts turn
the true value into the published one is in
[SPEC 4.5](../spec/SPEC.md#45-applying-the-rule-parts-to-a-point). Which of these a reader
can check from the public feed alone is in
[VERIFY, "Check the release rules"](../spec/VERIFY.md#check-the-release-rules): `cadf validate`
warns about a point that breaks one (P1 to P6), without failing the feed.

A metric appears from its first release on. Before that it is absent from the feed, not zero
([SPEC 4](../spec/SPEC.md#4-release-and-held-values)). A metric whose methodology entry has a
`series_start` has no true value before that date, so it is absent until its first release on or
after it.

Releases are automatic: no person approves a number. A person can only hold a metric (a freeze) or
ask for a correction, and a correction passes the same rule as any other change.

### Flows

A flow's periods follow one another with no gap and no overlap
([SPEC 4.4](../spec/SPEC.md#44-flows)). Its first release starts at its `series_start`, which a flow
must set. On a release day the job asks the source for the amount over `[P, D+1)` (lag 0), where P
is where the last released period ended, so the new period covers every day since the last release:

- On a day the schedule does not release, while the flow is frozen, or when an unmet
  `min_contributors` holds it, the item is **held**: it repeats the last period, its value,
  `value_as_of` and `released_at` unchanged. The next release covers the held days too, as one
  period. A held flow is never zero and never a new period.
- `value_as_of` is the last day of the period, `period_end` minus one day.
- `round_down` is invalid on a flow (rounded periods would not add up), and so are
  `never_decrease`, `large_change_holdout` and `max_share`, which are defined on levels. A
  holdout's `threshold_by` names a point. A released flow keeps its `series_start` in every later
  methodology version.
- The Atom entry of a flow states its period and says nothing about a hold: the server does not read
  the methodology, so it cannot tell a hold from a lagged release.

A flow's source computes the amount for exactly the period it is given. A source that sees the
period's edges only approximately (an hourly counter, for example) measures each edge the same way
whether it ends one period or starts the next, and the methodology entry's `description` states that
edge rule, so adjacent periods still add up.

### The job

In the reference library the job is `runJob(deps, now)` from `@fairmint/cadf/runtime` (README,
["Run the feed job"](library.md#run-the-feed-job)). `deps.context(methodology)` supplies the
adapters and the configuration, including the store and `config.feedStart`. A publisher schedules
it once a day after the cutoff and as an hourly sweep; both calls do the same thing:

1. Publish every snapshot from the feed's start through yesterday that is not complete, oldest
   first. A late run still publishes a missed day under that day's `as_of`.
2. Stop at a day whose inputs are not ready yet (a source throws `SourceNotReadyError`). Later days
   wait behind it, because their release rules read its release. The next sweep tries again. A
   source that will never have the inputs throws `SourceInputMissingError`, and the run fails and
   alerts.
3. Some days before a quarter ends (`previewDays`, default 7), send a restricted preview of what
   the quarter-start release would publish to the publisher's `AlertSink`. The preview holds true
   values, contributors and values not yet released, so a sink forwards only its safe lines
   (`previewLines`: metric, release date, action and outcomes, no value), as it does
   `report.summary` for a snapshot.
4. Run at most one queued correction. One that must wait for its time ([Clocks](#clocks)) does not
   count: the next one runs. When a day was refused with `release_too_early`, the correction still
   runs, since it may be what puts the time right, and the run then fails with the day's error.

A day that has its log entry and is not published is finished first, also when the clock was set
back over midnight and the day is no longer over by it.

A correction left unfinished with its log entry reserved comes before all of these
([History log](#history-log)).

**Sources.** A source is asked for one series at a time. Besides the metric key and the cutoff or
period, the request names the series' `dimensions` and `asset`, so one source can serve a metric
split by currency or venue; `fixtureSource` and `dailySumSource` pass both to their lookup as its
last argument. A source that never answers would stop the feed without an alert:
`PublisherConfig.sourceTimeoutMs` (off by default; `cadf serve` sets 5 minutes) fails the day after
that time instead
(`source_timeout`), and the next sweep asks again. The request then carries an `AbortSignal`, which
a source should hand to its query or `fetch` so the work ends too. A source answering for something
else, or in another shape, is refused with a sentence that names the source and the series
(`source_answer_invalid`).

**Alerts.** `logAlertSink(log)` is a ready-made `AlertSink` over a structured logger (`console`
works). It logs `report.summary`, `previewLines` and, for a failure, `errorLogFields(error)`: the
error's class name, its [code](#error-codes), and the step, source and series it happened at. It
never logs the restricted objects. Error messages and waiting reasons can quote private inputs (a
contributor id, a source's answer), so it leaves them out too. `logAlertSink(log, { errorDetail:
true })` adds the message, the chain of causes and the waiting reason. That output is restricted:
use it only where the log is as protected as the source data, for example on your own machine. To
see a preview's values (`previews[i].decision.published_value`), write a sink for a restricted
channel.

A snapshot can be published and still need a person. The job calls the sink's optional `warning`
(or `failed` when it has none) for these ([Clocks](#clocks)).

**Stopping.** `JobDeps.signal` ends a run early, for example on SIGTERM. It is read between days and
before each step, and a source being waited for is abandoned; a write to the ledger is always waited
for. The run returns with `stopped: true` and alerts nothing, and the next run goes on from the last
saved step.

Runs of one feed must not overlap: schedule them one at a time, or hold a lock around `runJob`. A
durable `Store` must also make each `saveStep` an atomic insert-if-absent followed by a compare (one
`INSERT ... ON CONFLICT DO NOTHING` and a read back, not a read then an insert), and each
`appendLog` one atomic write that fails unless the log still has the size the writer read, and
each `saveObserverChange` one that fails unless the entry's newest declaration is still the one
the change replaced (see [History log](#history-log)). As a last guard, the publisher refuses to finish a snapshot whose
decision and computed values name different methodologies, which only overlapping runs produce,
before anything is anchored.

A store's `loadPreviousRelease` returns, for a flow, its first released period's start
(`first_period_start`): the publisher refuses a methodology that moves a released flow's
`series_start`. Its `latestDecidedDate(feedId)` names the latest decided date: a date is decided
only after every earlier one, so lowering `feedStart` below a decided date makes the run refuse
the earlier dates (their flow periods would overlap). A past date changes only through a
correction. Do not raise `feedStart` past a decided day that is not published, since the run no longer
visits that day. While it is not anchored, every later day waits for it (`log_entry_held`); once it is,
the later days go on and readers find it missing. Corrections of earlier dates, and the requests queued after
them, then wait until you set `feedStart` back to that day and a run publishes it.

A store should also implement the optional `Store.incompleteDates(feedId, from, through)`, for
example as one indexed query on the step each snapshot reached. With it, a run reads only the days
that are not complete (and the preview days) instead of every day since the feed's start.

To keep a feed in your own database, implement `Store` for the job and `PublicFeedReader` for the
server (`MemoryStore` and `MemoryFeedReader` model them); objects go to an `ArchiveWriter`.
`MemoryFeedReader` over a lister of your own reads every snapshot for each request, unless the lister
has `version()`, a value that changes with every write: then it reads them once per version. Then run
the package's contract cases against each. They are plain functions, for any test runner:

<!-- prelude
import type { ArchiveWriter, Store } from "@fairmint/cadf/publisher";
declare function it(name: string, run: () => Promise<void>): void;
declare function emptyStore(): Promise<Store>;
declare function emptyArchive(): Promise<ArchiveWriter>;
-->
```ts
import { archiveContract, storeContract } from "@fairmint/cadf/testing";

for (const { name, run } of storeContract(emptyStore)) it(name, run);
for (const { name, run } of archiveContract(emptyArchive)) it(name, run);
```

`emptyStore` returns a store with nothing in it, for each case. A minor version may add cases.

Nothing in the job names a metric. What the reference publisher stores for review at each step is
in [VERIFY, "Recompute a value"](../spec/VERIFY.md#recompute-a-value).

### Clocks

The publisher's clock writes two times that readers rely on, so keep it synchronized (NTP).

- `released_at` must not be after the declaration's record time
  ([SPEC 4.1](../spec/SPEC.md#41-the-release-block)), and an item is never changed. A ledger client
  that can tell the time (`LedgerClient.now`; `CantonDeclarationLedger` has it when its API client
  implements `DeclarationLedgerApi.now`, as `jsonApiLedger` does) is asked before a day is
  computed and again before it is decided, and a release states the earlier of the two times. A local
  clock more than 2 seconds ahead stops the day (`clock_skew`), and no value is kept: the sources may
  have been asked before the day was over. Without it, or when the
  call fails, the check is skipped, and a `released_at` after the record time is alerted once the
  snapshot is out (`released_after_record`). Those items fail validation for good; fix the clock,
  then publish a correction of that date so readers have valid ones.
- A flow's release must not be earlier than its last one, and an item that repeats a release (a held
  point or flow) must not be recorded before the `released_at` it repeats. So while the clock is
  behind that time, the day stops with `release_too_early` (`ReleaseTooEarlyError`) and nothing
  decided, and the next sweep tries again. A held item is compared with the ledger's time when the
  client tells it, and exactly: the 2 seconds above do not apply to a time already fixed. So is a
  snapshot decided by an earlier run, before it is anchored. A point's own release has no such rule.
  See [A release time far ahead](#a-release-time-far-ahead) when the wait would be long.
- A flow's correction must be released after the item it replaces
  ([SPEC 8](../spec/SPEC.md#8-corrections)); readers refuse one that is not, and all that follows
  it, for good. So while the clock does not read later than the replaced item's `released_at`,
  `runCorrection` throws `CorrectionTooEarlyError` (`correction_too_early`) before it opens a
  revision. In the job the request stays in the queue, is alerted and is tried again on every run,
  and the days and other requests go on. After a clock that ran an hour fast is corrected, a flow of
  that date can be corrected once the hour has passed. When that time is wrong and more than a day
  off, the request is refused instead (`correction_refused`), so that the date's other series can be
  corrected.
- `published_at` orders the feed, and readers poll from the last position they read. The publisher
  never writes one before the newest published snapshot's: it repeats that time, or adds a second
  where the two would sort the wrong way round. A move of more than a minute is alerted
  (`published_at_moved`). After a clock that ran an hour fast is corrected, the next snapshots carry
  that later time, and pages list them once it has passed.

### A release time far ahead

A clock that ran ahead by more than a day, with a ledger client that could not tell the time, leaves
a `released_at` that is not reached for long. The items that state it fail validation for good.
What to do depends on what follows them:

- **A point, held:** every day that would repeat the wrong time is refused. File a correction of the
  date the message names, for its points only: a flow released then cannot be corrected yet. Lift a
  freeze of the series first. The job runs corrections although the day is refused, and the next
  sweep goes on: the held items then repeat the correction's time.
- **A flow, released:** nothing to do. When the last release's time is later than its own
  declaration's record time and more than a day away, the next release goes on at the true time.
  Its items are valid. `cadf validate` reports the one step back in time, beside the wrong item. A
  wait of up to a day is waited for.
- **A flow, held:** its correction would have to wait as long as the release. Publish a methodology
  (with a new name) that does not list the flow, and list it again, under the same key and
  `series_start`, for a day its schedule releases on. That release covers the days between.
- **Decided, and not anchored:** a snapshot whose own time has not come is not anchored before it.
  When that is too long and the message says to remove it, nothing of it was submitted: stop the
  publisher, delete that one snapshot from the store (with `cadf serve`, its file in
  `store/snapshots/`), and start again; the date is computed and decided anew. Delete with it any later
  day that is decided and has no log entry: a date is decided only after every earlier one. Never delete
  a snapshot that has a log entry. One with an entry may have been submitted: it is anchored when its
  time is up to a day away, and at once when it is further off, with `released_after_record`.

`published_at` was as far ahead if those snapshots were also published, so the feed's pages list
later ones only once that time has passed; the archive and the log list them at once.

A flow's correction that version 0.14 or earlier decided too early is refused in the same way while it
has no log entry (`correction_refused`): remove that revision from the store and file the request again.
So is a day that 0.15 or earlier decided with a flow released before its last release, because the clock
was behind (`release_too_early`, and waiting does not help), or with a held value that was corrected
since (`refused`): remove that day, and any later one without a log entry. With a log entry all of these
are finished, since every later snapshot waits for them. So is a day that a later one in the log went
past, which could not be decided again.

### Restoring the store

The store is the only copy of the salts, the true values and the log's saved steps. Back it up after
each run. A copy that misses the last snapshot cannot continue: the day would be computed again with
new salts and another release time, which never match the declaration already on the ledger. So
before it computes a day, and again before it reserves a log entry, the publisher compares the size
of the log in the feed's active declaration with the store's. When the ledger is ahead it stops with
`store_behind_ledger`. An interrupted run is not that case: its entry is reserved in the store before
anything is submitted, so a lost reply is recovered as before.

1. Stop the publisher, so nothing else writes.
2. Restore the newest copy of the store, and start again. For `cadf serve` that is the whole state
   directory ([Backup and recovery](publishing.md#backup-and-recovery)).
3. With no copy that holds every entry, start a new log: archive the feed's active declaration
   (`CantonDeclarationLedger.archiveDeclaration`), and start with an empty store and archive and
   `feedStart` after every date the old log anchored. For `cadf serve`, move `store/`, `archive/` and an old
   `store.json` out of the feed's state directory and keep the rest: with
   [several feeds](publishing.md#several-feeds-in-one-service), a feed whose directory shows nothing of it
   does not start. Readers must be told, as in
   [Retiring a release that is not an upgrade](#retiring-a-release-that-is-not-an-upgrade).

An empty store is refused while the feed has an active declaration with a log. A declaration made
outside the log does not stop a store whose own newest declaration is still active, also when that
is a copy with other observers from a change whose reply was lost. The error names the declaration
that is ahead. The check needs
`LedgerClient.activeDeclarations`; a client without it is not checked.

### Error codes

Every error the publisher, the runtime and the Canton ledger client make while a feed runs carries a
`code` from `CADF_ERROR_CODES` (type `CadfErrorCode`). A code never holds a value and is never
renamed; a minor version may add one. `errorContext(error)` reads it, with the `step`, `source` and
`series` where a run failed. An error thrown by your source keeps its class and message; its code is
`source_failed`, or the two source codes below. An error of your own store, archive, signer or
ledger client has no code, unless it sets one of these: its class name and the step say what failed.

| Code | What it means | What to do |
| --- | --- | --- |
| `source_not_ready` | The day's inputs are not there yet | Nothing: the next sweep retries |
| `source_input_missing` | A source will never have the day's inputs | Load them, or freeze the series ([Unblocking a stuck day](#unblocking-a-stuck-day)) |
| `source_failed`, `source_timeout` | A source threw, or did not answer in time | Fix the source; the next sweep retries |
| `source_answer_invalid`, `source_not_registered` | The answer is malformed or for something else; no source for a metric | Fix the source or its registration |
| `methodology_invalid` | The file breaks a rule, or changes the unit, kind or `series_start` of a released series | Fix the file; the error lists every problem ([Methodology changes](#methodology-changes)) |
| `methodology_name_reused` | The file changed and kept its name | Rename it, or restore it ([Methodology changes](#methodology-changes)) |
| `methodology_mismatch` | A decided day belongs to another version | Bring that file back, or pass it to `methodologyWithHash` as an earlier one |
| `signing_key_mismatch` | A submitted snapshot belongs to another key | Restore the key the message names until that snapshot is finished ([Rotate the signing key](publishing.md#rotate-the-signing-key)) |
| `signature_invalid` | The signer returned a signature its own public key does not verify; nothing was saved or archived | Fix the signer: its key and its public key must belong together. The next sweep signs again |
| `clock_skew` | The local clock is ahead of the ledger's | Fix the clock ([Clocks](#clocks)); the next sweep retries |
| `store_behind_ledger` | The store is an old copy | [Restore the newest one](#restoring-the-store) |
| `log_entry_held` | Another snapshot must be finished first; the message names it | Fix what stops that one |
| `ledger_unavailable` | The ledger's JSON API could not be reached, gave no answer in time, or refused a request (from `jsonApiLedger`) | Nothing at first: the next sweep retries. If it goes on, check the participant, its URL and the token, and read the message: it holds the ledger's answer, for example that an observer's participant has not vetted the package |
| `ledger_head_inactive`, `ledger_conflict` | The ledger does not match the store's log | Look for a second writer, a declaration or an observer change made by hand, or an old copy of the store |
| `ledger_command_invalid`, `ledger_answer_invalid` | A declaration cannot be written, or the answer cannot be read | Check the configuration and the API client |
| `archive_conflict` | The archive holds other bytes at a key; with `cadf serve` the message names the file | Look for a second writer; nothing is overwritten |
| `step_conflict`, `log_conflict`, `runs_overlapped` | Two runs wrote at once, or another process changed the files of a `FileStore` (`StoreChangedError`) | Run one at a time, and one process per state directory |
| `store_invalid` | The store returned what its contract rules out | Run `storeContract` against it |
| `date_order` | A later date is already decided | Correct past dates; do not lower `feedStart` |
| `config_invalid` | The configuration cannot work | Fix what the message names |
| `release_too_early` | A release time an item would follow or repeat has not come, or an earlier version decided a day with a wrong one | Check the clock; the next sweep retries. When the message says to remove a snapshot, only that helps ([Clocks](#clocks), [A release time far ahead](#a-release-time-far-ahead)) |
| `correction_too_early` | A flow's correction would not be released after the item it replaces | Check the clock ([Clocks](#clocks)); the job retries until that time has passed |
| `correction_refused`, `freeze_conflict` | An operator's request cannot be recorded or run | Read the message, and file it again |
| `run_stopped` | `signal` ended the run | Nothing |
| `released_after_record`, `published_at_moved` | Warnings, not failures | See [Clocks](#clocks) |
| `refused` | Any other refusal | Read the message |

## Freezes

An operator can hold one series, or every metric with a tag (for example every metric tagged
`customer`), at its last released value. The item then carries `freeze` in `privacy.suppression`,
repeats its last release, and has `next_release_not_before` `null`. A metric frozen before its
first release stays absent. A frozen flow repeats its last period; once the freeze is cleared, its
next release covers every frozen day as one period.

A freeze makes a new methodology version: the file with `rule.freeze` set on each frozen series and
each frozen tag added to `freeze_tags`, named `<name>.freeze-<suffix>`, where the suffix is 12 hex
characters derived from what is frozen. A base name too long for the suffix to fit the
128-character name limit is cut to 108 characters, and the suffix then also hashes the full name.
It has its own hash, so the freeze shows in every declaration it affects, and it is served at
`/methodology/<name>.freeze-<suffix>` like any other version.

Clearing a freeze returns the metric to the file's rule. It never loosens the file: a metric the
methodology file itself freezes (its `rule.freeze`, or one of its tags in the file's `freeze_tags`)
stays frozen. To release it, publish a new methodology file.

With `cadf serve`, an operator uses `cadf freeze` and `cadf unfreeze`
([Corrections and freezes](publishing.md#corrections-and-freezes)). In the reference library, freezes
are versioned records in a `FreezeStore` (`MemoryFreezeStore` in memory, `FileFreezeStore` in a file). Each change needs an author and a reason, and names the version it was based on, so two
operators cannot overwrite each other (`FreezeConflictError`). `checkFreezeTarget` returns the
problems with a target (an unknown series or tag) as a list; it does not throw, and neither the
store nor `effectiveMethodologyAt` checks the target, so a caller must refuse the change when the
list is not empty, or the freeze is recorded and holds nothing. `effectiveMethodologyAt` applies the
freezes in force at a snapshot's cutoff on top of the file (see
[Unblocking a stuck day](#unblocking-a-stuck-day) for those made later), and `freezeStatus` lists
what holds each series. `methodologyWithHash` (the job's required `methodologyFor`) finds by its hash
the file plus the freezes a snapshot was decided under, which the snapshot saved with its values
(`ComputeOutput.frozen`; for one of version 0.15 or earlier it tries the freezes of past times). A
correction that reserved its log entry with no request left in the queue finishes under the
methodology it was decided with, even after the freezes changed, and so does a day decided but not
finished (its anchor failed, say). When nothing reproduces that hash, the run alerts the correction
or day as failed, naming the hash, and every later snapshot waits for it. A day computed but not decided is computed again under the freezes in force.

### Unblocking a stuck day

A source that fails stops its day, and every later day waits behind it. Freezing the series lets
the feed go on without it: the publisher does not call the source of a frozen series, unless another
metric reads it as its holdout's `threshold_by`. But a failure is noticed after the day's cutoff, so
a freeze made in response is too late for that day by the rule above, and the feed stays stuck. A
publisher that wants freezes to unblock it asks for it, as `cadf serve` does:

<!-- prelude
import type { Methodology } from "@fairmint/cadf/publisher";
import { effectiveMethodologyAt, type FreezeStore } from "@fairmint/cadf/runtime";
declare const freezes: FreezeStore;
declare const methodology: Methodology;
-->
```ts
const effectiveMethodology = effectiveMethodologyAt(freezes, methodology, { includeCurrent: true });
```

Every day not yet decided then runs under the freezes in force at its cutoff and those in force now.
Clearing a freeze never reaches back: one in force at a day's cutoff still holds that day.
`methodologyWithHash` finds such a day's methodology again if it is decided and not finished.

## Corrections

Items and declarations are never changed. A correction of a past day publishes a new revision of
that day's snapshot ([SPEC 8](../spec/SPEC.md#8-corrections)):

- it holds only the corrected items;
- each item has a new id ending in `:r<revision>` ([SPEC 3.1](../spec/SPEC.md#31-item-ids)) and
  names the item it corrects in `replaces`;
- its declaration names, in `supersedes`, the declaration it supersedes;
- the original stays published in the archive and keeps verifying against its own declaration
  and its entry in the log (the correction is a later entry);
- the corrected values pass the same release rule as any other change;
- a corrected flow keeps the period of the item it replaces and is recomputed over that period.
  Holds published before the correction keep the earlier value; holds after it repeat the corrected
  one. A reader takes, for each period, its item with the latest `released_at`
  ([SPEC 9.6](../spec/SPEC.md#96-reading-flows)).

In the reference library a person files a correction request naming a date and the series to
correct, with a reason (`cadf correct`, for `cadf serve`). `checkCorrectionRequest` checks it before the publisher's store records it.
`MemoryCorrectionQueue` is a `CorrectionQueue` in memory, for tests and as the model for your own;
`FileCorrectionQueue` keeps it in a file.
The person never computes, decides or publishes a value: the job claims the request from its
`CorrectionQueue`, records the revision it will publish (`assign`), and runs `runCorrection`,
which recomputes those series from the sources under the freezes in force when the request was
made. A run that stops after publishing finishes that same revision on the next run, so one
request never publishes two revisions.

A correction is refused when the rule would hold the series instead of releasing it: a frozen
series, a day its schedule does not release (for example `quarter_start` on any day but a quarter's
last), or inputs the rule holds (no per-contributor values). A held value is the previous release,
so publishing it would turn the date back to older data. Freeze or schedule refusals open no
revision. A held flow item is never corrected: correct the release of its period instead.

Only a refusal by the publisher (`PublisherError`: an unknown series, nothing to correct, a wrong
revision) fails the request (`CorrectionQueue.fail`); a person files a new one after fixing the
cause. Any other error (the ledger, the archive, the store, a time that has not come) leaves the
request running, and the next run resumes the same revision (`JobResult.correction.status` is
`retrying`). Once a correction is anchored, it counts for the release rules of later days and
readers find it in the log, so from its log entry on it is finished whatever stopped it, never
failed. An unfinished correction resumes only with the same series.

### Anchoring on Canton

`jsonApiLedger({ url, token })` (`@fairmint/cadf/canton`) is a `DeclarationLedgerApi` over a
participant's Ledger JSON API v2; a client of your own works as well. An open local ledger has no token
and needs `userId` instead, any name.

`CantonDeclarationLedger` is idempotent by command id beyond the participant's deduplication period:
before every write it lists the publisher's active declarations
(`DeclarationLedgerApi.getActiveContracts`, which must return the complete set, for example from the
streaming active-contracts endpoint, not a list capped by the node) and reads the update of each one
the command could have created: one for the same feed and `as_of`, or one whose `history` names the
declaration it advances from. So a reply lost after an advance is recovered: the current declaration
is gone, and its successor shows the command id. The updates of the current declaration and of the
declarations a correction supersedes are not read, so a declaration anchors after the participant
pruned them. Any other candidate must still have a readable update, which holds within the
deduplication or retry window. A declaration that another command already created from the one
being advanced stops the write: the current declaration has its successor, and another would fork
the log. Every command prefers the newest `cadf-declaration` release
(`CADF_DECLARATION_PACKAGE_ID`, the last entry of the release list); the publisher's participant
and every observer's must vet it. The one exception is `archiveDeclaration`, which prefers the
package that created the declaration (see
[Retiring a release that is not an upgrade](#retiring-a-release-that-is-not-an-upgrade)).

## History log

A feed keeps exactly one active declaration, its head, which commits to every snapshot so far
([SPEC 6, History](../spec/SPEC.md#6-declaration-and-anchor)). Each declaration's `history` holds
the size and root of a log with one entry per declaration, corrections included, in the order they
were anchored.

- A feed's first declaration is a plain create with a log of one entry.
- Every later declaration exercises `CadfDeclaration_Advance` on the current one with only the new
  snapshot's fields and log root. The choice archives the current one and creates the next in one
  transaction, with its publisher, feed and observers and a log one entry longer.
- When `PublisherConfig.observers` changes, the next snapshot's `log` step first changes the head's
  observers: one command removes the dropped observers (`CadfDeclaration_RemoveObservers`), a
  later one adds the new ones (`CadfDeclaration_AddObservers`), so a dropped observer sees nothing
  after its removal. Each change has a command id fixed by the declaration it replaces
  (`cadf-<feed_id>-observers-<remove|add>-<contract id prefix>`) and is saved with
  `Store.saveObserverChange`, so an interrupted run resumes it. That holds when the observers were
  set back or changed again in between: before it plans the snapshot, the publisher looks for an
  active declaration that holds the head's log entry while the head it knows is gone
  (`LedgerClient.activeDeclarations`), records the change that made it, and goes on from there to
  the observers configured now. A client without that method resumes a change only while the
  observers stay as the interrupted run had them. A copy that no change of the publisher made stops
  the run (`ledger_conflict`) before the snapshot is planned. One case no run can see: a change
  that was submitted and has not committed yet. After a run stops or times out in an observer
  change, keep the observers as they are until a run succeeds, or wait a few minutes before you set
  them back. A snapshot planned while such a change is under way can never be anchored
  (`ledger_head_inactive`), and the feed must start a new log. A copy adds no log entry; the log
  document lists it in the entry's `observer_changes`. As the contract does, the publisher refuses an
  observer configured twice and the ledger client refuses the publisher as an observer.
- Once a snapshot is anchored, the publisher archives any earlier declaration of its own log still
  active, each with its own command id (`cadf-<feed_id>-archive-<contract id prefix>`). It leaves
  alone a declaration created outside its log (by hand, or under a retired release), which the
  validator fails as a second active declaration: archive that one with
  `CantonDeclarationLedger.archiveDeclaration`, which archives under the package that created it.

The snapshot's log position is reserved in the store and saved as its `log` step before anything
is submitted, with the publication mode and the signing key's id, so a resumed run sends the same
command even if the configuration changed in between. A run that resumes with another signing key is
refused with the id of the key to restore (`signing_key_mismatch`), because the declaration on the
ledger may already name it. A saved plan with an action other than a
create or an advance is refused, never anchored. The log has one writer per feed:
`Store.appendLog` fails when another writer appended first, and no snapshot takes a position while
an earlier one holds a position it has not anchored. Nor may a later snapshot be published while an
earlier one is anchored and not published: readers would take the earlier one for a snapshot the
host left out (`SyncResult.unserved`). So `runJob` finishes a correction that has its position,
anchored or not, before any later day, also when the queue lost its request. While it cannot be
finished, the days wait. They go on when a later snapshot is published already (by 0.14, or by a host
that publishes days itself): the job alerts it, and tries it again on each run while it is one of the
ten newest log entries. The publisher does not check that itself: a host that calls
`runCorrection` and `runSnapshot` directly finishes the correction first. It does check three cases, and
throws `LogEntryHeldError`, with nothing more decided or submitted: a correction is not started while a
later day is decided and not published; a day is neither started nor finished while an earlier day decided
with items is not in the log (for example because the ledger was down); and no snapshot is decided while
another holds a position it has not anchored. A held item could otherwise repeat a value that was
corrected before it, or be recorded before the release it repeats. The message names the snapshot to
finish first. `runJob` and `runThrough` finish a day that has its position before the other days.

The server lists `history` `log` and `log_url` for every feed in discovery and serves
`/<feed_id>/log`: the head and every entry, read from `PublicFeedReader.feedLog`
(`MemoryFeedReader.fromStore` reads it from the store). Each archive snapshot gets its `log_index`,
`history` and `consistency_proof`, and a `log_proof` computed against the current head when it is
served, so an archive's `ETag` changes with every new head. A log that does not rebuild to its
head's root is never served: the log and archive routes answer 503 `log_unavailable`. A feed whose
log has no head yet answers 404 `log_not_found`.

### Retiring a release that is not an upgrade

cadf-declaration 0.6.0 is not a smart contract upgrade of 0.5.0, so a 0.5.0 declaration cannot be
advanced under 0.6.0. A feed on 0.5.0 starts again:

1. Stop the publisher.
2. Archive every 0.5.0 declaration of the feed. `CantonDeclarationLedger.archiveDeclaration`
   archives a declaration under the package that created it (that package id is its
   `packageIdSelectionPreference`), so it works for a retired release while that package is still
   vetted on the publisher's participant and every observer's.
3. Unvet the 0.5.0 package.
4. Start the publisher on 0.6.0 with an empty store and archive, with `feedStart` after every date
   the old release anchored or archived, including a snapshot it did not finish publishing. Its
   first declaration starts a new log, under the same feed id. Not earlier: a declaration's command
   id is `cadf-<feed_id>-<date>-r<revision>`, so a date already anchored would reuse a command id
   the ledger may deduplicate, and an archive in write-once storage refuses different bytes at a
   key it already holds.

The new log does not extend the old one. A reader drops the heads it recorded of the old log
(VERIFY, "Check the log", step 4) and any items or read cursor it kept from that log, and starts
again. A sum or latest value taken from the old items is not a value of the new log; reset it or
keep it apart. Do this only on a network where nothing needs preserving, and tell the feed's
readers.

## Methodology changes

A new list of metrics or a retuned rule is a new methodology file with a new `name`. A file is never
edited once a snapshot has used it, and a name is never reused for different content. The publisher
archives the file just before it saves the first decision under it, so an edited file that kept its
name is refused (`methodology_name_reused`) with nothing decided or anchored: rename it, or restore
the published content, and the day runs. `assertMethodologyName(archive, methodology)` is the same
check for a service to make at start, before it serves the file.

A series keeps its kind and unit for good, and a released flow its `series_start`; publish anything
else under a new key. The publisher compares the file with each series' last release, or with that
release's latest anchored correction, before it computes a day or a correction, and refuses a change
(`methodology_invalid`). `assertSeriesKept(store, methodology)` is the same check for a service's start.
After a correction that changed the unit (versions before 0.16 allowed one), validators report the
series once more on its next day in the corrected unit (VERIFY S9); a new key avoids that.

`checkMethodologyProfiles` checks a new file against its profiles' rules (keys, dimensions,
aggregation level, asset), which an item would otherwise fail only once it is anchored. Set
`PublisherConfig.profiles` (for example to `bundledProfiles()` from `@fairmint/cadf/validate`), and
the publisher makes the check itself. The profiles you set are added to the bundled ones, which always
apply. It also refuses a methodology that breaks its schema or its own rules, and items that would fail
a reader's check of a single item.

Two things only the host can check. Every key that signed must stay listed with a validity that covers the
record time of what it signed (`cadf serve` checks its keys at start). And the feed's log has one writer: a
declaration made by hand is outside it.

A day decided under the earlier file and not finished needs that file once more: pass the earlier
files to `methodologyWithHash(freezes, methodology, [earlier])`, newest first. Without them the run
stops with `methodology_mismatch`.

Every version
a snapshot used, freeze versions included, is served at `/methodology/<name>` for the life of the
feed ([SPEC 10](../spec/SPEC.md#10-methodology)), so anyone can check an old item against the rule
that applied to it. A key keeps its kind across versions (a new meaning is a new key), and a flow's
periods stay contiguous across a change: the first release under the new version starts where the
last one ended. A version that raises a flow's `lag_days` holds it until the new rule's period would
end after the last one, so it never publishes an empty period. In the reference server, the current version is served from the bundled file as soon as it is
deployed, even before a snapshot uses it. When that file was edited in place and the archive holds the
published content of its name, the archived text is served. Older versions come from the publisher's archive, each
only while its hash is that of a published snapshot.
