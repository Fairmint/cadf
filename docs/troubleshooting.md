# Troubleshooting

[Docs](README.md) › [Operate a feed](operating.md) › Troubleshooting

Start with what you see. The service's log names each failure by a [code](#error-codes).

| You see | Look at |
| --- | --- |
| An error line with a `code` | [Error codes](#error-codes) |
| `/status` says `waiting`, and `snapshots_behind` grows | [Unblocking a stuck day](#unblocking-a-stuck-day) |
| `clock_skew`, `release_too_early`, `released_after_record` | [Clocks](#clocks) |
| `store_behind_ledger`, or the store is lost | [Restoring the store](#restoring-the-store) |
| The service refuses to start after a new key | [Rotate the signing key](deploying.md#rotate-the-signing-key) |
| `cadf validate` fails | The report names the check; [VERIFY](../spec/VERIFY.md) explains it |
| A reader holds items back | [When something is missing](consuming.md#when-something-is-missing) |

## Error codes

Every error the publisher, the runtime and the Canton ledger client make while a feed runs carries a
`code` from `CADF_ERROR_CODES` (type `CadfErrorCode`). A code never holds a value. A
new version may add or change one. `errorContext(error)` reads it, with the `step`, `source` and
`series` where a run failed. An error thrown by your source keeps its class and message; its code is
`source_failed`, or the two source codes below. An error of your own store, archive, signer or
ledger client has no code, unless it sets one of these: its class name and the step say what failed.

| Code | What it means | What to do |
| --- | --- | --- |
| `source_not_ready` | The day's inputs are not there yet | Nothing: the next sweep retries |
| `source_input_missing` | A source will never have the day's inputs | Load them, or freeze the series ([Unblocking a stuck day](#unblocking-a-stuck-day)) |
| `source_failed`, `source_timeout` | A source threw, or did not answer in time | Fix the source; the next sweep retries |
| `source_answer_invalid`, `source_not_registered` | The answer is malformed or for something else; no source for a metric | Fix the source or its registration |
| `methodology_invalid` | The file breaks a rule, or changes the unit, kind or `series_start` of a released series | Fix the file; the error lists every problem ([Methodology changes](operating.md#methodology-changes)) |
| `methodology_name_reused` | The file changed and kept its name | Rename it, or restore it ([Methodology changes](operating.md#methodology-changes)) |
| `methodology_mismatch` | A decided day belongs to another version | Bring that file back, or pass it to `methodologyWithHash` as an earlier one |
| `signing_key_mismatch` | A submitted snapshot belongs to another key | Restore the key the message names until that snapshot is finished ([Rotate the signing key](deploying.md#rotate-the-signing-key)) |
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
| `snapshot_order` | A later snapshot is already decided | Correct past snapshots; do not move the schedule's start back |
| `config_invalid` | The configuration cannot work | Fix what the message names |
| `release_too_early` | A release time an item would follow or repeat has not come, or an earlier version decided a day with a wrong one | Check the clock; the next sweep retries. When the message says to remove a snapshot, only that helps ([Clocks](#clocks), [A release time far ahead](#a-release-time-far-ahead)) |
| `correction_too_early` | A flow's correction would not be released after the item it replaces | Check the clock ([Clocks](#clocks)); the job retries until that time has passed |
| `correction_refused`, `freeze_conflict` | An operator's request cannot be recorded or run | Read the message, and file it again |
| `run_stopped` | `signal` ended the run | Nothing |
| `released_after_record`, `published_at_moved` | Warnings, not failures | See [Clocks](#clocks) |
| `refused` | Any other refusal | Read the message |

## Unblocking a stuck day

A source that fails stops its day, and every later day waits behind it. Either fix the source, and the next run goes on, or
[freeze the series](operating.md#corrections-and-freezes-from-the-command-line): the feed goes on without it, because the publisher does
not call the source of a frozen series, unless another metric reads it as its holdout's `threshold_by`.

<details>
<summary>In your own host: let a freeze reach the day that is already stuck</summary>

A failure is noticed after the snapshot's `as_of`, so a freeze made in response is too late for that snapshot by default. A publisher that wants
freezes to unblock it asks for it, as `cadf serve` does:

<!-- prelude
import type { Methodology } from "@fairmint/cadf/publisher";
import { effectiveMethodologyAt, type FreezeStore } from "@fairmint/cadf/runtime";
declare const freezes: FreezeStore;
declare const methodology: Methodology;
-->
```ts
const effectiveMethodology = effectiveMethodologyAt(freezes, methodology, { includeCurrent: true });
```

Every snapshot not yet decided then runs under the freezes in force at its `as_of` and those in force now.
Clearing a freeze never reaches back: one in force at a snapshot's `as_of` still holds that snapshot.
`methodologyWithHash` finds such a day's methodology again if it is decided and not finished.

</details>

## Clocks

The publisher's clock writes two times that readers rely on: `released_at` and `published_at`. **Keep it synchronized (NTP).** An item is
never changed, so one with a wrong time fails validation for good.

| Code | What happened | What to do |
| --- | --- | --- |
| `clock_skew` | The local clock is more than 2 seconds ahead of the ledger's. The day stops, and no value is kept | Fix the clock; the next run goes on |
| `release_too_early` | The clock is behind a release time that an item would follow or repeat | Usually wait; for a time far ahead, see [below](#a-release-time-far-ahead) |
| `correction_too_early` | A flow's correction would not be released after the item it replaces | Wait: the request stays queued and is tried on every run |
| `released_after_record` | A snapshot is out with a `released_at` after its record time. Those items fail validation for good | Fix the clock, then publish a correction of that date, so readers have valid ones |
| `published_at_moved` | A snapshot was dated more than a minute later, to keep the feed in order | Fix the clock. Pages list the next snapshots once that time has passed |

<details>
<summary>The rules behind each</summary>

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

</details>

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

## Restoring the store

The store is the only copy of the salts, the true values and the log's saved steps. A copy that misses the last snapshot cannot continue:
the snapshot would be computed again with new salts and another release time, which never match the declaration already on the ledger. So the
publisher compares its log with the one in the feed's active declaration, and stops with `store_behind_ledger` when the ledger is ahead.

1. Stop the publisher, so nothing else writes.
2. Restore the newest copy of the store, and start again. For `cadf serve` that is the whole state
   directory ([Backup and recovery](deploying.md#backup-and-recovery)).
3. With no copy that holds every entry, start a new log: archive the feed's active declaration
   (`CantonDeclarationLedger.archiveDeclaration`), and start with an empty store and archive and
   a first snapshot (`CADF_FEED_START`) after every one the old log anchored. For `cadf serve`, move `store/`, `archive/` and an old
   `store.json` out of the feed's state directory and keep the rest: with
   [several feeds](several-feeds.md), a feed whose directory shows nothing of it
   does not start. Readers must be told, as in
   [Retiring a release that is not an upgrade](history-log.md#retiring-a-release-that-is-not-an-upgrade).

<details>
<summary>What the check covers, and what it leaves alone</summary>

- The publisher compares before it computes a day, and again before it reserves a log entry. The error names the declaration that is ahead.
- An interrupted run is not this case: its entry is reserved in the store before anything is submitted, so a lost reply is recovered.
- An empty store is refused while the feed has an active declaration with a log.
- A declaration made outside the log does not stop a store whose own newest declaration is still active, also when that is a copy with
  other observers from a change whose reply was lost.
- The check needs `LedgerClient.activeDeclarations`; a client without it is not checked.

</details>
