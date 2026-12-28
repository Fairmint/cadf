# Publish from your own code

[Docs](README.md) › [Run a publisher](publishing.md) › Publish from your own code

Two ways to build a publisher into your own system:

| You want to | Use |
| --- | --- |
| Keep `cadf serve`, and replace a part: the signer, the store, the alerts | [Extend the service](#extend-the-service) |
| Run the parts in your own process, scheduler or web framework | The rest of this page |

[`examples/publish-and-serve.ts`](../examples/publish-and-serve.ts) is the whole loop in one file, with no ledger: a
methodology, two sources, several snapshots, the feed served over HTTP, and a reader verifying it.

```mermaid
flowchart LR
  source["MetricSource<br/>your data"] --> job["runJob<br/>your scheduler"]
  job <--> store[("Store<br/>your database")]
  job --> ledger["CantonDeclarationLedger"]
  job --> archive[("ArchiveWriter<br/>your object storage")]
  store --> handler["createFeedHandler<br/>your web framework"]
  archive --> handler
```

## Write a metric source

A `MetricSource` computes metric values for the publisher. It states the `kinds` it computes, and
each request is one of them:

- a **point** (`kind: "point"`): the level at `request.cutoff`, the instant the value describes
  (holders of record at that moment). The value echoes the cutoff.
- a **flow** (`kind: "flow"`): the amount over `request.period`, `[start, end)` between two instants
  (shares issued during the period). The value echoes the period: `period_start` is its start and
  `cutoff` its end. Count only what happened inside the period, never a running total, so the
  amounts of adjacent periods add up ([SPEC 3.3](../spec/SPEC.md#33-points-and-flows)).

The publisher refuses a value that does not echo its request, and a methodology that binds a
metric to a source of another kind.

<!-- prelude
declare function countHolders(site: string, cutoff: Date): Promise<string>;
declare function countIssued(from: Date, to: Date): Promise<string>;
-->
```ts
import {
  cutoffIso,
  dailySumSource,
  hashInput,
  type MetricSource,
  periodLabel,
  requiredParam,
} from "@fairmint/cadf/publisher";

// A point: the level at the cutoff.
export const holders: MetricSource = {
  kinds: ["point"],
  async compute(request) {
    if (request.kind !== "point") throw new Error("holders computes points");
    const site = String(requiredParam(request.params, "site", "holders"));
    const count = await countHolders(site, request.cutoff); // your query here
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(request.cutoff),
      value: count,
      input_hashes: [hashInput(`holders:${site}`, { count })],
    };
  },
};

// A flow: the amount over [start, end).
export const issued: MetricSource = {
  kinds: ["flow"],
  async compute(request) {
    if (request.kind !== "flow") throw new Error("issued computes flows");
    const { start, end } = request.period;
    const count = await countIssued(start, end); // issued_at >= start and issued_at < end
    return {
      metric_key: request.metric_key,
      cutoff: cutoffIso(end),
      period_start: cutoffIso(start),
      value: count,
      input_hashes: [hashInput(`issuances@${periodLabel(request.period)}`, { count })],
    };
  },
};

// A flow summed from one amount per UTC day: adjacent periods add up by construction.
export const issuedDaily = dailySumSource(async (_metricKey, date) => {
  const from = new Date(`${date}T00:00:00Z`);
  return countIssued(from, new Date(from.getTime() + 86_400_000));
});
```

`@fairmint/cadf/publisher` has the parts most sources share:

- strict `source_params` readers (`onlyParams`, `requiredParam`, `enumParam`, `stringListParam`,
  `boundedIntParam`) that refuse unknown or malformed parameters;
- `hashInput`, `cutoffIso` and `periodLabel` for the evidence a reviewer checks; label a flow's
  inputs `<input>@<start>/<end>`;
- `dailySumSource`, a flow summed from daily amounts, and `fixtureSource`, a point from a function
  of the instant, for tests and replays;
- `lazySource(kinds, load)`, to open a connection on first use;
- `SourceNotReadyError` (the whole snapshot should wait for the inputs: the job tries it again later) and
  `SourceInputMissingError` (they will never come: the run fails and alerts).

The example has a complete point source and flow source.

A source with no value returns `null`: that metric repeats its last release or is left out, and the rest of the snapshot
goes on. A source may also answer with what it has: a level of an earlier instant (its `cutoff`), or a flow that starts later
than asked, which leaves a gap that a correction can fill.

A source is asked for one series at a time. The request names its `dimensions` and `asset`, so one source can serve a
metric split by currency or venue.

## Anchor on Canton

`CantonDeclarationLedger` (`@fairmint/cadf/canton`) anchors each snapshot as a `CadfDeclaration`
as the publisher party: the feed's first declaration is created, and each later one advances the
current one, so the feed keeps exactly one active declaration over a log of every snapshot
([The history log](history-log.md)). It takes the three Ledger JSON API v2
calls it makes as a structural type (`DeclarationLedgerApi`), so any client works and the package
depends on no Canton SDK. `jsonApiLedger` is such a client, over plain HTTP. A retried run never
creates a second declaration.

<!-- prelude
declare const publisherParty: string;
declare function accessToken(): Promise<string>;
-->
```ts
import { CantonDeclarationLedger, jsonApiLedger } from "@fairmint/cadf/canton";

const api = jsonApiLedger({
  url: "https://participant.example.com/api/json-api",
  token: accessToken, // asked for every request
});
const ledger = new CantonDeclarationLedger({ api, publisherParty });
```

A client of your own must forward the `transactionFormat` the submit passes, which asks for the
created-event blob, and the `packageIdSelectionPreference`, which picks the `cadf-declaration`
release that has the history log. Give it a `now()` that tells the ledger's time, so that a local clock
that runs ahead stops a snapshot before it is decided ([Clocks](troubleshooting.md#clocks)).

## Run the feed job

`runJob` (`@fairmint/cadf/runtime`) is the job you run on a timer, at least as often as the feed publishes. It
publishes every snapshot of `config.schedule` that is due, oldest first, stops at one whose inputs are not ready, sends
the preview of a coming release, and runs at most one queued correction.

**Only when something changes?** Leave `config.schedule` out and call `runSnapshot(context, asOf)`
(`@fairmint/cadf/publisher`). A snapshot holds what happened *before* its `as_of`, so a change at 09:30:12.4 is in the one
of 09:30:13: use the first whole second after the change, once it has passed. Still run `runJob` on a timer: it finishes a
snapshot that was interrupted, and runs corrections.

The result's `status` says what the call did:

| `status` | Means |
| --- | --- |
| `published` | The snapshot is out |
| `empty` | No metric had anything to release, so there is no snapshot |
| `exists` | A snapshot of that `as_of` was out already, and your change is **not** in it. Call it again with a later second |

<!-- prelude
import type { Methodology, PublisherContext } from "@fairmint/cadf/publisher";
declare const methodology: Methodology;
declare const publisherContext: PublisherContext; // adapters and config, with config.schedule
-->
```ts
import {
  effectiveMethodologyAt,
  logAlertSink,
  MemoryFreezeStore,
  methodologyWithHash,
  runJob,
} from "@fairmint/cadf/runtime";

const freezes = new MemoryFreezeStore();
const result = await runJob({
  methodology,
  effectiveMethodology: effectiveMethodologyAt(freezes, methodology),
  methodologyFor: methodologyWithHash(freezes, methodology),
  context: (m) => ({ ...publisherContext, methodology: m }),
  alerts: logAlertSink(console),
});
```

Set `profiles` in the context's `config` (`bundledProfiles()` from `@fairmint/cadf/validate`, and your
own from `parseProfile`) and a methodology that breaks its profile's rules is refused before a snapshot is
computed under it.

Runs of one feed must not overlap: schedule them one at a time, or hold a lock around `runJob`.
[Operate a feed](operating.md#the-job) says what a run does, step by step.

<details>
<summary>Alerts, timeouts and stopping early</summary>

A source that never answers would stop the feed without an alert:
`PublisherConfig.sourceTimeoutMs` (off by default; `cadf serve` sets 5 minutes) fails the snapshot after
that time instead
(`source_timeout`), and the next sweep asks again. The request then carries an `AbortSignal`, which
a source should hand to its query or `fetch` so the work ends too. A source answering for something
else, or in another shape, is refused with a sentence that names the source and the series
(`source_answer_invalid`).

**Alerts.** `logAlertSink(log)` is a ready-made `AlertSink` over a structured logger (`console`
works). It logs `report.summary`, `previewLines` and, for a failure, `errorLogFields(error)`: the
error's class name, its [code](troubleshooting.md#error-codes), and the step, source and series it happened at. It
never logs the restricted objects. Error messages and waiting reasons can quote private inputs (a
contributor id, a source's answer), so it leaves them out too. `logAlertSink(log, { errorDetail:
true })` adds the message, the chain of causes and the waiting reason. That output is restricted:
use it only where the log is as protected as the source data, for example on your own machine. To
see a preview's values (`previews[i].decision.published_value`), write a sink for a restricted
channel.

A snapshot can be published and still need a person. The job calls the sink's optional `warning` (or `failed` when it has
none) for these ([Clocks](troubleshooting.md#clocks)).

**Stopping.** `JobDeps.signal` ends a run early, for example on SIGTERM. It is read between snapshots and
before each step, and a source being waited for is abandoned; a write to the ledger is always waited
for. The run returns with `stopped: true` and alerts nothing, and the next run goes on from the last
saved step.

</details>

## Keep the state in your own database

Implement `Store` for the job and `PublicFeedReader` for the server (`MemoryStore` and `MemoryFeedReader` model them).
Objects go to an `ArchiveWriter`. Then run the package's contract cases against each, with any test runner:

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

`emptyStore` returns a store with nothing in it, for each case. A new version may add cases.

These writes must be atomic:

| Method | Must |
| --- | --- |
| `saveStep` | Insert if absent, then compare: one `INSERT ... ON CONFLICT DO NOTHING` and a read back, not a read then an insert |
| `appendLog` | Fail unless the log still has the size the writer read |
| `saveObserverChange` | Fail unless the entry's newest declaration is still the one the change replaced ([Observers](history-log.md#change-the-observers)). It can come when the next entry is already reserved |

<details>
<summary>What the other store methods promise</summary>

- `loadPreviousRelease` returns, for a flow, its first released period's start (`first_period_start`): the publisher
  refuses a methodology that moves a released flow's `series_start`. It passes over a release that was withdrawn (its effective
  decision has the action `withdraw`) for the one before it.
- `latestWithdrawal` returns the newest `value_as_of` that was withdrawn and not given again, so that no later snapshot releases it.
- `latestDecided(feedId)` names the newest decided `as_of`. Snapshots are decided in order, so an earlier start in
  `schedule.from` makes the run refuse the earlier ones. A past snapshot changes only through a correction.
- `listSnapshots(feedId, first, last)` lists the stored snapshots between two `as_of` instants, with the step each reached:
  for example one indexed query.
- `MemoryFeedReader` over a lister of your own reads every snapshot for each request, unless the lister has `version()`,
  a value that changes with every write: then it reads them once per version.
- As a last guard, the publisher refuses to finish a snapshot whose decision and computed values name different
  methodologies, which only overlapping runs produce, before anything is anchored.
- `runJob` finishes every snapshot a run began, whatever `config.schedule` now says. A decided snapshot that is not
  anchored holds up every later one (`log_entry_held`).

</details>

## Serve a feed

`createFeedHandler` turns a `FeedHost` (one or several feeds under one base URL) into a Fetch API
handler that answers every route of the spec, with `ETag`s, `304`s and JSON errors:

<!-- prelude
import type { FeedHost } from "@fairmint/cadf/server";
declare const host: FeedHost;
-->
```ts
import { createFeedHandler } from "@fairmint/cadf/server";

export default { fetch: createFeedHandler(host, { basePath: "/cadf", cors: true }) };
```

Each feed's `FeedServerContext` names a `PublicFeedReader` over the snapshots the publisher stored
(`MemoryFeedReader.fromStore` for the in-memory store); the example shows a complete one.
`{ cors: true }` lets browser consumers on any origin read the feed.

### Routes

| Route | Scope | Handler |
| --- | --- | --- |
| `/.well-known/canton-asset-feed.json` | Publisher: lists every feed and every signing key | `discoveryResponse(host, ifNoneMatch)` |
| `/methodology/<name>` | Publisher | `methodologyResponse(host, name, ifNoneMatch)` |
| `/keys/<key_id>` | Publisher | `keyResponse(host, keyId, ifNoneMatch)` |
| `/<feed_id>/feed.json?since=&limit=` | One feed | `feedJsonResponse(host, feedId, query, ifNoneMatch)` |
| `/<feed_id>/feed.atom?since=&limit=` | One feed | `feedAtomResponse(host, feedId, query, ifNoneMatch)` |
| `/<feed_id>/archive/<as_of>` | One feed | `archiveResponse(host, feedId, asOf, ifNoneMatch)` |
| `/<feed_id>/log?start=&limit=` | One feed | `logResponse(host, feedId, query, ifNoneMatch)` |
| `/<feed_id>/log/consistency?from=` | One feed | `logConsistencyResponse(host, feedId, from, ifNoneMatch)` |

A reader never builds these paths: it takes every URL from the discovery document, so adding a second feed is invisible
to existing readers.

<details>
<summary>Your own router, errors, and hosts of several feeds</summary>

**Your own router.** `createFeedHandler` answers GET and HEAD (405 otherwise), checks request syntax, answers 404
`not_found` for any other path, and turns every refusal into a `{ "error", "message" }` JSON body with its status. A framework
that falls through to its own routes calls `routeFeedRequest(host, { path, query, ifNoneMatch })` instead, which answers
`null` for a path that is not a feed route. You can also call each handler above yourself; its last argument is the
request's `If-None-Match` header. Leave `cors` off when the host or a CDN sets CORS itself.

**Errors.** A handler throws `FeedHttpError`; `feedErrorResponse(error)` maps it to the same JSON body. A
malformed request is a 400: `invalid_as_of` (an archive `as_of` that is not an instant),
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

**Several feeds.** On a host of several feeds, one feed whose reader fails or takes longer than two seconds does not hold up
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

</details>

## Extend the service

`@fairmint/cadf/service` exports what `cadf serve` runs. `serviceConfigFromEnv` reads the variables
above, and `startService` takes the parts you replace: `signer`, `storage` (a `Store` with the
`PublicFeedReader` that serves it), `archive`, `ledger`, `sources`, `alerts`, `corrections`,
`freezes` and `configuredKeys`. The rest stays as it is.

<!-- prelude
declare function page(text: string): void;
-->
```ts
import { logAlertSink } from "@fairmint/cadf/runtime";
import { serviceConfigFromEnv, startService } from "@fairmint/cadf/service";

const log = { info: console.log, warn: console.warn, error: console.error };
const alerts = logAlertSink(log);
const service = await startService(serviceConfigFromEnv(process.env), {
  env: process.env,
  log,
  alerts: {
    ...alerts,
    failed(what, error) {
      alerts.failed(what, error);
      // The error itself is restricted: its message can quote source data.
      page(`the feed's ${what} failed`);
    },
  },
});
process.once("SIGTERM", () => void service.close());
```

- Pass a `signer`, `ledger` or `sources` of your own to `serviceConfigFromEnv` too
  (`serviceConfigFromEnv(env, { signer })`), so that it does not ask for their variables.
- For several feeds, `startFeeds(feedsConfigFromEnv(env, parts), { env, log, parts })`, where
  `parts(feedId)` returns the same parts for one feed. A signer signs under a key id of its feed's
  own, also when both use one key (`signingKeyIdFor`). Feeds that share a key id already must each list
  the same entry for it in `configuredKeys`.
- Several instances, or a feed in your own database: implement `Store` for the job and
  `PublicFeedReader` for the server, as the in-memory ones model, test them with `storeContract`
  and `archiveContract` ([Keep the state in your own database](#keep-the-state-in-your-own-database)), and pass both as `storage`.
  Runs of one feed must still not overlap.
- `FileStore`, `FileArchive`, `FileFreezeStore` and `FileCorrectionQueue` are exported for a host
  that keeps its state in files; `jsonApiLedger` is in `@fairmint/cadf/canton`.
- A publisher with its own process model or scheduler uses `runJob` and `createFeedHandler`
  directly ([Publish from your own code](library.md)).

**Many active declarations.** Before every write the anchor lists the active declarations the publisher
party sees through `/v2/state/active-contracts`. The participant refuses an HTTP answer longer than its
`http-list-max-elements-limit` (200 by default, HTTP 413). `jsonApiLedger` then reads the same list over
the endpoint's WebSocket, so a proxy in front of the participant must let WebSockets through. It uses the
runtime's `WebSocket` (Node.js 22 or later), or the one you pass as `webSocketImpl`.
