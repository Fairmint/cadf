# Operating a CADF feed

This page is informative. It explains, in plain words, how a CADF feed runs day to day: where it
is served, what a snapshot holds, when a number may change, and what an operator can and cannot do. The rules
themselves are in the specification ([`spec/SPEC.md`](../spec/SPEC.md)) and in how to check them
([`spec/VERIFY.md`](../spec/VERIFY.md)). Where this page and the specification differ, the
specification wins.

The examples use the illustrative methodology
[`spec/examples/methodology.json`](../spec/examples/methodology.json): the `equity` profile keys
`equity/valuation_usd` and `equity/holders_count`, and extension keys under `example.com/`.

## Routes

One base URL can serve several feeds of the same publisher
([SPEC 9](../spec/SPEC.md#9-documents-and-routes)). What belongs to the publisher is served once,
at the base URL; what belongs to one feed is under that feed's id. In the reference server
(`@fairmint/cadf/server`) each route is one handler, and a host passes it a `FeedHost` (every
feed's `FeedServerContext`; a single context is a host of one feed):

| Route | Scope | Handler |
| --- | --- | --- |
| `/.well-known/canton-asset-feed.json` | Publisher: lists every feed and every signing key | `discoveryResponse(host)` |
| `/methodology/<name>` | Publisher | `methodologyResponse(host, name)` |
| `/keys/<key_id>` | Publisher | `keyResponse(host, keyId)` |
| `/<feed_id>/feed.json?since=&limit=` | One feed | `feedJsonResponse(host, feedId, query)` |
| `/<feed_id>/feed.atom?since=&limit=` | One feed | `feedAtomResponse(host, feedId, query)` |
| `/<feed_id>/archive/<date>` | One feed | `archiveResponse(host, feedId, date)` |

A feed-scoped handler answers 404 `feed_not_found` for a feed id the host does not serve. Every
feed of a host shares its base URL, network, publisher, observers and declaration package id; a
host whose feeds disagree, list a feed twice, or use the reserved feed ids `keys` or
`methodology` answers 503 `host_misconfigured`. `feedUrls(base, feedId)` and
`publisherUrls(base)` build the URLs, so the publisher's `methodology_url` and the discovery
document agree.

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
- `release.next_release_not_before` is the earliest day a different number may appear, or `null`
  while the metric is frozen.

A flat line with an old `value_as_of` means "not released since", not "no activity".
`privacy.suppression` on each item names the rule parts that apply to it
([SPEC 4.3](../spec/SPEC.md#43-rule-names-in-privacysuppression)), for example `daily` for a
daily count, or
`quarter_start; round_down-100000000; never_decrease; large_change_holdout; max_share-0.3` for a
quarterly total. The parameters behind each part are in the methodology. Which of these a reader
can check from the public feed alone is in
[VERIFY, "Check the release rules"](../spec/VERIFY.md#check-the-release-rules).

A metric appears from its first release on. Before that it is absent from the feed, not zero
([SPEC 4](../spec/SPEC.md#4-release-and-held-values)). A metric whose methodology entry has a
`series_start` has no true value before that date, so it is absent until its first release on or
after it.

Releases are automatic: no person approves a number. A person can only hold a metric (a freeze) or
ask for a correction, and a correction passes the same rule as any other change.

### The job

In the reference library the job is `runJob` from `@fairmint/cadf/runtime` (README,
["Run the feed job"](../README.md#run-the-feed-job)). A publisher schedules it once a day after
the cutoff and as an hourly sweep; both calls do the same thing:

1. Publish every snapshot from the feed's start through yesterday that is not complete, oldest
   first. A late run still publishes a missed day under that day's `as_of`.
2. Stop at a day whose inputs are not ready yet (a source throws `SourceNotReadyError`). Later days
   wait behind it, because their release rules read its release. The next sweep tries again. A
   source that will never have the inputs throws `SourceInputMissingError`, and the run fails and
   alerts.
3. Some days before a quarter ends (`previewDays`, default 7), send a restricted preview of what
   the quarter-start release would publish to the publisher's `AlertSink`. The preview holds true
   values and contributors, so a sink forwards only its safe lines (`previewLines`), as it does
   `report.summary` for a snapshot.
4. Run at most one queued correction.

Nothing in the job names a metric. What the reference publisher stores for review at each step is
in [VERIFY, "Recompute a value"](../spec/VERIFY.md#recompute-a-value).

## Freezes

An operator can hold one series, or every metric with a tag (for example every metric tagged
`customer`), at its last released value. The item then carries `freeze` in `privacy.suppression`,
repeats its last release, and has `next_release_not_before` `null`. A metric frozen before its
first release stays absent.

A freeze makes a new methodology version: the file with `rule.freeze` set on each frozen series and
each frozen tag added to `freeze_tags`, named `<name>.freeze-<suffix>`, where the suffix is 12 hex
characters derived from what is frozen. A base name too long for the suffix to fit the
128-character name limit is cut to 108 characters, and the suffix then also hashes the full name.
It has its own hash, so the freeze shows in every declaration it affects, and it is served at
`/methodology/<name>.freeze-<suffix>` like any other version.

Clearing a freeze returns the metric to the file's rule. It never loosens the file: a metric the
methodology file itself freezes (its `rule.freeze`, or one of its tags in the file's `freeze_tags`)
stays frozen. To release it, publish a new methodology file.

In the reference library, freezes are versioned records in a `FreezeStore` (`MemoryFreezeStore` in
memory). Each change needs an author and a reason, and names the version it was based on, so two
operators cannot overwrite each other (`FreezeConflictError`). `checkFreezeTarget` returns the
problems with a target (an unknown series or tag) as a list; it does not throw, and neither the
store nor `effectiveMethodologyAt` checks the target, so a caller must refuse the change when the
list is not empty, or the freeze is recorded and holds nothing. `effectiveMethodologyAt` applies the
freezes in force at a snapshot's cutoff on top of the file, and `freezeStatus` lists what holds each
series.

## Corrections

Items and declarations are never changed. A correction of a past day publishes a new revision of
that day's snapshot ([SPEC 8](../spec/SPEC.md#8-corrections)):

- it holds only the corrected items;
- each item has a new id ending in `:r<revision>` ([SPEC 3.1](../spec/SPEC.md#31-item-ids)) and
  names the item it corrects in `replaces`;
- its declaration names, in `supersedes`, the declaration it supersedes;
- the original stays published in the archive and keeps verifying against its own declaration;
- the corrected values pass the same release rule as any other change.

In the reference library a person files a correction request naming a date and the series to
correct, with a reason. `checkCorrectionRequest` checks it before the publisher's store records it.
The person never computes, decides or publishes a value: the job claims the request from its
`CorrectionQueue`, records the revision it will publish (`assign`), and runs `runCorrection`,
which recomputes those series from the sources under the freezes in force when the request was
made. A run that stops after publishing finishes that same revision on the next run, so one
request never publishes two revisions. A failed request stays failed; a person files a new one
after fixing the cause.

## Methodology changes

A new list of metrics or a retuned rule is a new methodology file with a new `name`. A file is never
edited once a snapshot has used it, and a name is never reused for different content. Every version
a snapshot used, freeze versions included, is served at `/methodology/<name>` for the life of the
feed ([SPEC 10](../spec/SPEC.md#10-methodology)), so anyone can check an old item against the rule
that applied to it. In the reference server, the current version is served from the bundled file as soon as it is
deployed, even before a snapshot uses it. Older versions come from the publisher's archive, each
only while its hash is that of a published snapshot.
