# Operate a feed

[Docs](README.md) › Operate a feed

What happens after a feed is live: what each run does, when a number may change, and what a person can and cannot do. Something
is wrong right now? Go to [Troubleshooting](troubleshooting.md).

| You want to | Go to |
| --- | --- |
| Fix a wrong number | [Corrections](#corrections) |
| Take back a number you cannot replace | [Withdraw a value](#withdraw-a-value) |
| Hold a metric, or get a stuck feed going | [Freezes](#freezes) |
| Add, remove or change a metric | [Methodology changes](#methodology-changes) |
| Change the signing key | [Rotate the signing key](deploying.md#rotate-the-signing-key) |
| Watch the feed, back it up | [Monitoring](deploying.md#monitoring), [Backup and recovery](deploying.md#backup-and-recovery) |

## How the feed works

The feed publishes a **snapshot** at each instant of its schedule (`CADF_EVERY`, once a day by default), with one **item** per
released metric and dimension set. Each snapshot is committed on Canton as the Merkle root of its items, and each item is signed.

For each snapshot the job computes the true value of each metric. The metric's **release rule** then decides what is published:

```mermaid
flowchart TD
  value["The true value at as_of"] --> frozen{"Frozen?"}
  frozen -->|yes| held["Held: repeat the last release,<br/>with its old value_as_of"]
  frozen -->|no| due{"Is a release due?"}
  due -->|no| held
  due -->|yes| parts["Apply the other rule parts:<br/>rounding, minimum contributors, ..."]
  parts --> released["Released: value_as_of<br/>and released_at advance"]
```

A reader sees the outcome in the item's `release` block ([SPEC 4.1](../spec/SPEC.md#41-the-release-block)):

- `value_as_of` is the instant the number describes; for a flow, the end of its period;
- `released_at` is when that number was released;
- `next_release_not_before`, on a metric with a schedule, is the earliest time of its next release. A frozen metric has none.

A flat line with an old `value_as_of` means "not released since", not "no activity". Before its first release a metric is absent
from the feed, not zero.

Releases are automatic: no person approves a number. A person can only hold a metric (a freeze) or ask for a correction, and a
correction passes the same rule as any other change.

<details>
<summary>Releases that keep the number, rule names, and what a reader can check</summary>

- A rule part can keep the number in a release: `never_decrease` keeps it when the new value is lower, and an unmet
  `min_contributors` keeps it until enough contributors changed. That is still a release: `value_as_of` and `released_at`
  advance while the number stays the same, so `value_as_of` does not reveal that a rule fired.
- `privacy.suppression` on each item names the rule parts that apply to it
  ([SPEC 4.3](../spec/SPEC.md#43-release-rules)), for example `round_down-1000; never_decrease`, or `none`. The parameters behind each part are in the methodology.
- How the parts turn the true value into the published one is in
  [RULES](../spec/RULES.md).
- Which of these a reader can check from the public feed alone is in
  [VERIFY, "Check the series"](../spec/VERIFY.md#check-the-series). `cadf validate` fails a feed that breaks one.
- The reference publisher skips a snapshot before a metric's `series_start`, and a frozen metric unless another metric reads it as its
  holdout's `threshold_by`. A skipped metric has no stored true value, inputs or contributors for that snapshot
  ([VERIFY, "Recompute a value"](../spec/VERIFY.md#recompute-a-value)).

</details>

### Flows

The reference publisher makes a flow's periods follow one another with no gap and no overlap (the standard only forbids an
overlap, [SPEC 3.3](../spec/SPEC.md#33-points-and-flows)). The first starts at the flow's `series_start`, which this service requires.
Each later one starts where the last released one ended, and ends at the latest instant its schedule and lag allow:

- When nothing is due, while the flow is frozen, or when an unmet `min_contributors` holds it, the item is **held**: it
  repeats the last period, its value, `value_as_of` and `released_at` unchanged. The next release covers the time since, as
  one period. A held flow is never zero and never a new period.
- `value_as_of` is the end of the period.
- `round_down`, `never_decrease`, `large_change_holdout` and `max_share` are for points, so they are invalid on a flow. A
  released flow keeps its `series_start` in every later methodology version.

A flow's source computes the amount for exactly the period it is given. A source that sees the
period's edges only approximately (an hourly counter, for example) measures each edge the same way
whether it ends one period or starts the next, and the methodology entry's `description` states that
edge rule, so adjacent periods still add up.

### The job

`cadf serve` runs the job at its start and then every `CADF_SWEEP_MINUTES`; a host of its own calls
[`runJob`](library.md#run-the-feed-job). Every run does the same:

1. **Publish every missing snapshot** that is due, oldest first. A late run still publishes a missed one under its own `as_of`.
2. **Go on without a value that is missing.** A source that returns `null` has none: that metric repeats its last release, or is
   left out when it has none, and the others go out. A source that wants the snapshot to wait throws `SourceNotReadyError`, and
   the next run tries again; later snapshots wait behind it. Any other error fails the run and alerts.
3. **Preview a scheduled release**, when a host gives a `PreviewLog`. Some time before (`previewLead`, default `P7D`), send a
   restricted preview of what the release would publish to the publisher's `AlertSink`.
4. **Run at most one queued correction.**

<details>
<summary>The exact order when something is unfinished, and what a preview may show</summary>

- A correction left unfinished with its log entry reserved comes before all of these ([Anchoring](history-log.md#one-writer-one-order)).
- A snapshot that has its log entry and is not published is finished first, also when the clock was set back past its `as_of`.
- A correction that must wait for its time ([Clocks](troubleshooting.md#clocks)) does not count as the one of step 4: the next one
  runs. When a snapshot was refused with `release_too_early`, the correction still runs, since it may be what puts the time right, and
  the run then fails with the snapshot's error.
- The preview holds true values, contributors and values not yet released, so a sink forwards only its safe lines (`previewLines`:
  metric, release time, action and outcomes, no value), as it does `report.summary` for a snapshot. To see a preview's values
  (`previews[i].decision.published_value`), write a sink for a restricted channel.

</details>

## Corrections and freezes from the command line

The operator commands leave a request in the state directory, and the running service takes the
requests up at its next sweep, oldest first. They need access to that directory and nothing else: run
them where it is mounted, as the service's user (`docker exec <container> cadf ...` does both). A demo
takes none.

```sh
cadf correct 2027-01-05 --series example-warehouse/stock:grade=premium \
  --reason "late scanner upload" --author ops@example.com
cadf freeze example-warehouse/shipped --reason "scanner under repair" --author ops@example.com
cadf unfreeze example-warehouse/shipped --reason "repaired" --author ops@example.com
cadf requests
```

- **`cadf correct`** asks for a correction of one snapshot, by its `as_of`. Put the source right first: the service
  computes the named series again, under the same release rule, and publishes them as a new revision
  ([below](#corrections)). Nobody types a value. A request is refused
  when that snapshot was never published, or has another request open. `--withdraw` takes the value back and gives none
  ([below](#withdraw-a-value)).
- **`cadf freeze`** holds a series, or every series with a `--tag`, at its last released value, from
  the next snapshot decided on. A frozen series is not asked of its source, so a freeze also gets a feed
  going whose snapshot is stuck on a broken source. The freeze is public: items under it name a
  methodology version that states it ([below](#freezes)).
- **`cadf unfreeze`** lifts it. A snapshot whose `as_of` fell within the freeze stays held.
- **`cadf requests`** shows what waits, what was refused and why, every correction with its revision,
  and the freezes in force; `--json` adds every freeze change ever made. Its output is restricted.

A request file the service may not read, such as another user's with a strict umask, holds back
nothing else. The service logs `cadf operator request could not be read` with its id at every sweep,
and takes it up, after the later ones, once it can read it: correct its owner or its mode, or delete it.

The reason and the author are required and kept, and never published or logged. To withdraw a
request the service has not taken up yet, delete its file, `<state-dir>/requests/<id>.json`.

## Corrections

Items and declarations are never changed. A correction publishes a new revision of the snapshot it corrects
([SPEC 8](../spec/SPEC.md#8-corrections)):

```mermaid
flowchart LR
  subgraph r1["Revision 1, still published"]
    a["holders 12,000"]
    b["shares 400"]
  end
  subgraph r2["Revision 2"]
    a2["holders 13,000"]
  end
  a2 -->|replaces| a
  r2 -->|"supersedes<br/>(on Canton)"| r1
```

- It holds only what it changes or adds. Each item has a new id ending in `:r<revision>`, and one that changes an item names it
  in `replaces`.
- **It can release data that came late**: a metric the snapshot held or left out, when its value was due then. Once a later
  snapshot has released that value, correct the later one.
- The original stays in the archive and keeps verifying.
- Nobody types a value: the job computes the series again from the sources, under the same release rule.
- A corrected flow keeps the period of the item it replaces.

**A correction is refused when the rule would hold the series** instead of releasing it: a frozen series, a snapshot in which its
schedule releases nothing, or inputs the rule holds. A held value is the previous release, so publishing it would replace the
value with older data. To correct a value that later snapshots repeat, correct the snapshot that released it. A value released
before the metric had its present `lag` cannot be released again under it either: withdraw it.

### Withdraw a value

When a published value is wrong and there is no right one to give, take it back:

```sh
cadf correct 2027-01-05 --series example-warehouse/shipped --withdraw \
  --reason "counted another client's boxes" --author ops@example.com
```

- The correction says `withdrawn` in place of a value. Readers then use the release before it, and a flow has a gap.
- It asks no source and passes no rule, so it also works for a frozen metric.
- Later snapshots do not give the value again, and the ones that repeat it are taken back with it. The next release is as usual.
- To give a right value later, correct the same snapshot again without `--withdraw`.
- The withdrawn item stays in the archive and keeps verifying.

**Readers need 0.22** (specification 0.6) first: an older one refuses the withdrawal and holds that revision back.

<details>
<summary>Holds around a corrected flow, retries, and the library's queue</summary>

- **Holds of a flow** published before the correction keep the earlier value; holds after it repeat the corrected one. A reader takes,
  for each period, its item with the latest `released_at` ([SPEC 9.6](../spec/SPEC.md#96-reading-flows)).
- **The library.** `checkCorrectionRequest` checks a request before the publisher's store records it. `MemoryCorrectionQueue` is a
  `CorrectionQueue` in memory, for tests and as the model for your own; `FileCorrectionQueue` keeps it in a file.
- **One request, one revision.** The job claims the request, records the revision it will publish (`assign`), and runs `runCorrection`,
  which recomputes the series under the freezes in force when the request was made. A run that stops after publishing finishes that
  same revision on the next run.
- **What fails a request.** Only a refusal by the publisher (`PublisherError`: an unknown series, nothing to correct, a wrong revision);
  file a new one after fixing the cause. Any other error (the ledger, the archive, the store, a time that has not come) leaves the
  request running, and the next run resumes the same revision (`JobResult.correction.status` is `retrying`). Freeze or schedule refusals
  open no revision.
- **Once anchored it is finished**, whatever stopped it, never failed: it counts for the release rules of later snapshots, and readers find it
  in the log. An unfinished correction resumes only with the same series.

</details>

## Freezes

An operator can hold one series, or every metric with a tag (for example every metric tagged
`customer`), at its last released value. The item then carries `freeze` in `privacy.suppression`,
repeats its last release, and has no `next_release_not_before`. A metric frozen before its
first release stays absent. A frozen flow repeats its last period; once the freeze is cleared, its
next release covers the frozen time as one period.

- **It is public.** A freeze makes a new methodology version, named `<name>.freeze-<suffix>`, with its own hash, so it shows in every
  declaration it affects.
- **Clearing it returns the metric to the file's rule**, and never loosens the file: a metric the methodology file itself freezes stays
  frozen. To release it, publish a new methodology file.
- **It can get a stuck feed going**, because a frozen series is not asked of its source
  ([Unblocking a stuck snapshot](troubleshooting.md#unblocking-a-stuck-snapshot)).

<details>
<summary>Freezes in the library, and how a version's name is made</summary>

The version is the file with `rule.freeze` set on each frozen series and each frozen tag added to `freeze_tags`. The suffix is 12 hex
characters derived from what is frozen. A base name too long for the suffix to fit the 128-character name limit is cut to 108
characters, and the suffix then also hashes the full name.

In the reference library, freezes
are versioned records in a `FreezeStore` (`MemoryFreezeStore` in memory, `FileFreezeStore` in a file). Each change needs an author and a reason, and names the version it was based on, so two
operators cannot overwrite each other (`FreezeConflictError`). `checkFreezeTarget` returns the
problems with a target (an unknown series or tag) as a list; it does not throw, and neither the
store nor `effectiveMethodologyAt` checks the target, so a caller must refuse the change when the
list is not empty, or the freeze is recorded and holds nothing. `effectiveMethodologyAt` applies the
freezes in force at a snapshot's `as_of` on top of the file (see
[Unblocking a stuck snapshot](troubleshooting.md#unblocking-a-stuck-snapshot) for those made later), and `freezeStatus` lists
what holds each series. `methodologyWithHash` (the job's required `methodologyFor`) finds by its hash
the file plus the freezes a snapshot was decided under, which the snapshot saved with its values
(`ComputeOutput.frozen`). A
correction that reserved its log entry with no request left in the queue finishes under the
methodology it was decided with, even after the freezes changed, and so does a snapshot decided but not
finished (its anchor failed, say). When nothing reproduces that hash, the run alerts the correction
or snapshot as failed, naming the hash, and every later snapshot waits for it. A snapshot computed but not decided is computed again under the freezes in force.

</details>

## Methodology changes

Which metrics a feed publishes, and their release rules, are the publisher's methodology file
([SPEC 10](../spec/SPEC.md#10-methodology)). Adding, removing or retuning a metric is a new file, not a code change.

| Rule | Why |
| --- | --- |
| New content has a new `name`. A file is never edited once a snapshot has used it | Its hash is in every item and declaration that used it. An edited file that kept its name is refused (`methodology_name_reused`), with nothing decided or anchored |
| A series keeps its kind and unit for good, and a released flow its `series_start`. Publish anything else under a new key | Readers join a series over time. A change is refused (`methodology_invalid`) |
| Every version a snapshot used stays served at `/methodology/<name>` for the life of the feed | Anyone can check an old item against the rule that applied to it |

Run [`cadf check --previous`](cli.md#cadf-check) before you deploy a new file.

<details>
<summary>How the publisher checks this, and what a host must do itself</summary>

- The publisher archives the file just before it saves the first decision under it. `assertMethodologyName(archive, methodology)` is the
  same check for a service to make at start, before it serves the file.
- It compares the file with each series' last release, or with that release's latest anchored correction, before it computes a snapshot or a
  correction. `assertSeriesKept(store, methodology)` is the same check for a service's start.
- `checkMethodologyProfiles` checks a new file against its profiles' rules (keys, dimensions, aggregation level, asset), which an item
  would otherwise fail only once it is anchored. Set `PublisherConfig.profiles` (for example to `bundledProfiles()` from
  `@fairmint/cadf/validate`), and the publisher makes the check itself. The profiles you set are added to the bundled ones, which always
  apply. It also refuses a methodology that breaks its schema or its own rules, and items that would fail a reader's check of a single
  item.
- Two things only the host can check. Every key that signed must stay listed with a validity that covers the record time of what it signed
  (`cadf serve` checks its keys at start). And the feed's log has one writer: a declaration made by hand is outside it.
- A snapshot decided under the earlier file and not finished needs that file once more: pass the earlier files to
  `methodologyWithHash(freezes, methodology, [earlier])`, newest first. Without them the run stops with `methodology_mismatch`.
- A flow's periods stay contiguous across a change: the first release under the new version starts where the last one ended. A version
  that raises a flow's `lag` holds it until the new rule's period would end after the last one, so it never publishes an empty
  period.
- The reference server serves the current version from the bundled file as soon as it is deployed, even before a snapshot uses it. When that
  file was edited in place and the archive holds the published content of its name, the archived text is served. Older versions come from
  the publisher's archive, each only while its hash is that of a published snapshot.

</details>

## When something goes wrong

These sections were on this page before, and messages of the package name them:

| Section | Now at |
| --- | --- |
| "Error codes" | [Troubleshooting, Error codes](troubleshooting.md#error-codes) |
| "Clocks" | [Troubleshooting, Clocks](troubleshooting.md#clocks) |
| "Restoring the store" | [Troubleshooting, Restoring the store](troubleshooting.md#restoring-the-store) |
| "History log", "Anchoring on Canton" | [The history log on Canton](history-log.md) |
| "Routes" | [Publish from your own code, Routes](library.md#routes) |
