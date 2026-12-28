# The history log on Canton

[Docs](README.md) › [Operate a feed](operating.md) › The history log

A feed keeps exactly **one active declaration**, its head. The head commits to every snapshot so far, so checking one contract
confirms the feed's whole history ([SPEC 6](../spec/SPEC.md#6-declaration-and-anchor), [SPEC 5.7](../spec/SPEC.md#57-history-log)).

```mermaid
flowchart LR
  d1["Declaration 1<br/>archived<br/>log: 1 entry"] -->|Advance| d2["Declaration 2<br/>archived<br/>log: 2 entries"]
  d2 -->|Advance| d3["Declaration 3: the head<br/>active<br/>log: 3 entries"]
  d3 -.- log["Log root covers<br/>snapshots 1, 2 and 3"]
```

- The first declaration is a plain create with a log of one entry.
- Every later one exercises `CadfDeclaration_Advance` on the current one: one transaction archives it and creates the next, with a log one
  entry longer. A correction is an entry too.
- The log cannot be rewritten without readers noticing: each log they read must extend the ones they saw before.

You need the rest of this page only to run a ledger client of your own, to change observers, or to move to a new release of the contract.

## Anchoring

`jsonApiLedger({ url, token })` from `@fairmint/cadf/canton` talks to a participant's Ledger JSON API v2; a client of your own works as
well. An open local ledger has no token and needs `userId` instead, any name.

`CantonDeclarationLedger` never anchors a snapshot twice, also when a reply was lost and the participant's deduplication period has passed.

<details>
<summary>How it recognizes a declaration it already made, and which package it uses</summary>

Before every write it lists the publisher's active declarations (`DeclarationLedgerApi.getActiveContracts`, which must return the complete
set, for example from the streaming active-contracts endpoint, not a list capped by the node). It reads the update of each one the command
could have created: one for the same feed and `as_of`, or one whose `history` names the declaration it advances from. So a reply lost after
an advance is recovered: the current declaration is gone, and its successor shows the command id.

The updates of the current declaration and of the declarations a correction supersedes are not read, so a declaration anchors after the
participant pruned them. Any other candidate must still have a readable update, which holds within the deduplication or retry window. A
declaration that another command already created from the one being advanced stops the write: the current declaration has its successor,
and another would fork the log.

Every command prefers one `cadf-declaration` release (`CADF_DECLARATION_PACKAGE_ID`), which is not always the newest; the
publisher's participant and every observer's must vet it. The one exception is `archiveDeclaration`, which prefers the package that created
the declaration.

Once a snapshot is anchored, the publisher archives any earlier declaration of its own log still active, each with its own command id
(`cadf-<feed_id>-archive-<contract id prefix>`). It leaves alone a declaration created outside its log (by hand, or under a retired
release), which the validator fails as a second active declaration: archive that one with `CantonDeclarationLedger.archiveDeclaration`.

</details>

## One writer, one order

The log has one writer per feed, and snapshots enter it one at a time. When one is unfinished, later ones wait and the error names it
(`log_entry_held`).

<details>
<summary>How positions are reserved, and what waits for what</summary>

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
anchored or not, before any later snapshot, also when the queue lost its request. While it cannot be
finished, the other snapshots wait. They go on when a later snapshot is published already (by a host
that publishes snapshots itself): the job alerts it, and tries it again on each run while it is one of the
ten newest log entries. The publisher does not check that itself: a host that calls
`runCorrection` and `runSnapshot` directly finishes the correction first. It does check three cases, and
throws `LogEntryHeldError`, with nothing more decided or submitted: a correction is not started while a
later one is decided and not published; a snapshot is neither started nor finished while an earlier one decided
with items is not in the log (for example because the ledger was down); and no snapshot is decided while
another holds a position it has not anchored. A held item could otherwise repeat a value that was
corrected before it, or be recorded before the release it repeats. The message names the snapshot to
finish first. `runJob` and `runThrough` finish a snapshot that has its position before the others.

</details>

## Change the observers

Observers are the parties that see the declarations on Canton. Change `CADF_OBSERVERS` (`PublisherConfig.observers`), and the next snapshot
applies it: first a command that removes the dropped observers, then one that adds the new ones, so a dropped observer sees nothing after
its removal.

> [!CAUTION]
> After a run stops or times out in an observer change, keep the observers as they are until a run succeeds, or wait a few minutes before
> you set them back. A snapshot planned while such a change is under way can never be anchored (`ledger_head_inactive`), and the feed must
> start a new log. When you [hold your party's key yourself](own-party-key.md), wait a day instead: the signed change stays valid that long.

<details>
<summary>How an interrupted change is resumed</summary>

Each change has a command id fixed by the declaration it replaces (`cadf-<feed_id>-observers-<remove|add>-<contract id prefix>`) and is saved
with `Store.saveObserverChange`, so an interrupted run resumes it. That holds when the observers were set back or changed again in between:
before it plans the snapshot, the publisher looks for an active declaration that holds the head's log entry while the head it knows is gone
(`LedgerClient.activeDeclarations`), records the change that made it, and goes on from there to the observers configured now. A client without
that method resumes a change only while the observers stay as the interrupted run had them. A copy that no change of the publisher made stops
the run (`ledger_conflict`) before the snapshot is planned.

A copy adds no log entry; the log document lists it in the entry's `observer_changes`. As the contract does, the publisher refuses an
observer configured twice, and the ledger client refuses the publisher as an observer.

</details>

### An observer that is out of date

On Canton, the participant of every party on a contract needs the contract's package. So when a feed moves to a new version of
the contract, its observers upgrade first. One that has not is removed, and added again once it is up to date.

| The observer's participant | Publish | Remove the observer |
| --- | --- | --- |
| Has vetted only the earlier version | Under the earlier version. Under the new one, remove the observer first | Yes, under the earlier version |
| Is offline, with the package vetted | Yes | Yes |
| Has vetted no version, or no longer hosts the party | No | No |

In the last case, the participant's operator has to vet the package or host the party again. Otherwise the feed starts a new log
under a new feed id. Ask observers to keep the package vetted until you have removed them.

Remove an observer that is out of date before the first snapshot under the new version. A snapshot already planned names the head
as it was, so after a failed attempt a removal comes too late for it. For the same reason, do not change the observers while a
snapshot is planned but not anchored.

## What the server serves

The server lists `history` `log` and `log_url` for every feed in discovery and serves
`/<feed_id>/log`: the head and every entry, read from `PublicFeedReader.feedLog`
(`MemoryFeedReader.fromStore` reads it from the store). Each archive snapshot gets its `log_index`,
`history` and `consistency_proof`, and a `log_proof` computed against the current head when it is
served, so an archive's `ETag` changes with every new head. A log that does not rebuild to its
head's root is never served: the log and archive routes answer 503 `log_unavailable`. A feed whose
log has no head yet answers 404 `log_not_found`.

## Retiring a release that is not an upgrade

cadf-declaration 0.6.0 is not a smart contract upgrade of 0.5.0, so a 0.5.0 declaration cannot be
advanced under 0.6.0. A feed on 0.5.0 starts again:

1. Stop the publisher.
2. Archive every 0.5.0 declaration of the feed. `CantonDeclarationLedger.archiveDeclaration`
   archives a declaration under the package that created it (that package id is its
   `packageIdSelectionPreference`), so it works for a retired release while that package is still
   vetted on the publisher's participant and every observer's.
3. Unvet the 0.5.0 package.
4. Start the publisher on 0.6.0 with an empty store and archive, with a first snapshot after every one
   the old release anchored or archived, including a snapshot it did not finish publishing. Its
   first declaration starts a new log, under the same feed id. Not earlier: a declaration's command
   id is `cadf-<feed_id>-<as_of>-r<revision>`, so an `as_of` already anchored would reuse a command id
   the ledger may deduplicate, and an archive in write-once storage refuses different bytes at a
   key it already holds.

The new log does not extend the old one. A reader drops the heads it recorded of the old log
(VERIFY, "Check the log", step 4) and any items or read cursor it kept from that log, and starts
again. A sum or latest value taken from the old items is not a value of the new log; reset it or
keep it apart. Do this only on a network where nothing needs preserving, and tell the feed's
readers.
