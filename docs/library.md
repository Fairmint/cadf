# Publish from your own code

[`cadf serve`](publishing.md) is the shortest way to run a feed, and
[it can be extended](publishing.md#extend-the-service) with a signer, a store or alerts of yours. This page
is for a host that has its own process, scheduler or web framework: it shows the parts `cadf serve` is made of.

[`examples/publish-and-serve.ts`](../examples/publish-and-serve.ts) puts all of them together in one file
that runs with no ledger: a methodology, a point and a flow source, a week of snapshots over the in-memory
adapters, the feed served on `node:http`, and the consumer reading it back. The [API reference](https://fairmint.github.io/cadf/api/) has every option and type of the parts below.

## Write a metric source

A `MetricSource` computes metric values for the publisher. It states the `kinds` it computes, and
each request is one of them:

- a **point** (`kind: "point"`): the level at `request.cutoff`, the exclusive end of the value date
  (holders of record at the end of the day). The value echoes the cutoff.
- a **flow** (`kind: "flow"`): the amount over `request.period`, `[start, end)` on UTC midnights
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
  of the date, for tests and replays;
- `lazySource(kinds, load)`, to open a connection on first use;
- `SourceNotReadyError` (the inputs are not there yet: the job retries the day later) and
  `SourceInputMissingError` (they never will be: the run fails and alerts).

The example has a complete point source and flow source.

## Anchor on Canton

`CantonDeclarationLedger` (`@fairmint/cadf/canton`) anchors each snapshot as a `CadfDeclaration`
as the publisher party: the feed's first declaration is created, and each later one advances the
current one, so the feed keeps exactly one active declaration over a log of every snapshot
([Operating, "History log"](operating.md#history-log)). It takes the three Ledger JSON API v2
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
that runs ahead stops a day before it is decided ([Clocks](operating.md#clocks)).

## Run the feed job

`runJob` (`@fairmint/cadf/runtime`) is the job a publisher schedules, daily after the cutoff and
as an hourly sweep. It publishes every missed day through yesterday, oldest first, stops at a day
whose inputs are not ready, sends the quarter-end preview, and runs at most one queued correction.

<!-- prelude
import type { Methodology, PublisherContext } from "@fairmint/cadf/publisher";
declare const methodology: Methodology;
declare const publisherContext: PublisherContext; // adapters and config, with config.feedStart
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
own from `parseProfile`) and a methodology that breaks its profile's rules is refused before a day is
computed under it.

Runs of one feed must not overlap. Operator freezes, corrections and the store's concurrency
contract are in [Operating a feed](operating.md#the-job).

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
`{ cors: true }` lets browser consumers on any origin read the feed. The routes, and how to call
each handler from your own framework, are in [Operating a feed](operating.md#routes).
