# Run a publisher

[Docs](README.md) › Run a publisher

`cadf serve` publishes and serves a feed from one process. You bring the definitions and your data; it does the
signing, the anchoring on Canton, the schedule and the web server.

```mermaid
flowchart LR
  subgraph yours["You bring"]
    methodology["Methodology<br/>which metrics,<br/>which release rules"]
    profile["Profile<br/>keys, units,<br/>dimensions"]
    sourcesmod["Sources module<br/>reads your data"]
  end
  yours --> serve["cadf serve"]
  serve --> feed["Feed over HTTPS"]
  serve --> canton["Declaration<br/>on Canton"]
  key["Signing key"] --> serve
```

| You bring | What it is | Example |
| --- | --- | --- |
| Methodology | A JSON file: the metrics, each a [point or a flow](concepts.md#two-kinds-of-number), and when and how each may be released ([SPEC 10](../spec/SPEC.md#10-methodology)) | [`methodology.json`](../examples/publisher-service/methodology.json) |
| Profile | A JSON file: the vocabulary of your kind of asset ([SPEC 11](../spec/SPEC.md#11-profiles)). The package ships [`equity`](../spec/profiles/equity/README.md); for anything else [write your own](#publish-your-own-asset-class) | [`profile.json`](../examples/publisher-service/profile.json) |
| Sources module | JavaScript that computes each value from your database, an API or Canton ([how to write one](library.md#write-a-metric-source)) | [`sources.mjs`](../examples/publisher-service/sources.mjs) |
| For a real feed | A signing key, and a Canton participant with a party of yours ([Deploy a publisher](deploying.md)) | |

> [!IMPORTANT]
> Everything in the feed is public. The publisher here makes public items only, so publish aggregates, never the records
> behind them.

## Quickstart

[`examples/publisher-service`](../examples/publisher-service) publishes an illustrative warehouse
of coffee: the stock at the end of each day, in two grades, and what was shipped during it. Try it
with no ledger first. Without `CADF_LEDGER_JSON_API_URL` the service is a demo: it signs with a
fresh key, anchors in memory and keeps nothing, so it refuses to start on MainNet.

In one terminal:

```sh
npm install @fairmint/cadf
export CADF_METHODOLOGY=node_modules/@fairmint/cadf/examples/publisher-service/methodology.json
export CADF_PROFILES=node_modules/@fairmint/cadf/examples/publisher-service/profile.json
export CADF_SOURCES=node_modules/@fairmint/cadf/examples/publisher-service/sources.mjs
export CADF_BASE_URL=http://localhost:8080
export CADF_FEED_START=$(node -p 'new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10)')
export CADF_SETTLE_SECONDS=0
npx cadf serve
```

In a second terminal, in the same directory, read every page of the feed and check it:

```sh
npx cadf validate http://localhost:8080 --since start \
  --profile node_modules/@fairmint/cadf/examples/publisher-service/profile.json
```

It ends with `RESULT: PASS` and exits 0. To see what a reader downloads, open
<http://localhost:8080/.well-known/canton-asset-feed.json> and follow the URLs in it.

<details>
<summary>Notes: why three days ago, Windows, running from a checkout</summary>

- **The start date.** A day is published once it is over, so a feed that starts today has its first items tomorrow, after
  00:00 UTC. The log has one `cadf snapshot` line for each of the three days.
- **`CADF_SETTLE_SECONDS=0`** shows a snapshot as soon as it is published. A real feed keeps the default of two
  minutes, so that a reader's cursor never passes a snapshot that is still being saved.
- **`--profile`** gives the validator the rules of a profile the package does not ship. Without it they are skipped with
  a warning.
- **Windows.** The commands are for a POSIX shell: use Git Bash or WSL.
- **From a checkout** of this repository: `bun run build`, point the variables at `examples/publisher-service`, and run
  `node dist/cli.js` in place of `npx cadf`.

</details>

## Make it yours

1. Copy the [example's files](../examples/publisher-service).
2. In the methodology, set your `name`, `feed_id` and `asset`, and list your metrics.
3. For an asset class other than equity, [write a profile](#publish-your-own-asset-class).
4. In the sources module, replace the numbers with queries of your data.
5. [Check the files](#check-before-you-deploy), and run them as above.
6. [Deploy](deploying.md): Canton, a signing key and a durable volume, on DevNet first.

## Check before you deploy

Published items are anchored and cannot be changed, so a wrong unit or a wrong kind costs a new metric key. `cadf check`
finds such mistakes in the files first:

```sh
cadf check methodology.json --profile profile.json --sources sources.mjs --previous live.json
```

| It checks | With |
| --- | --- |
| The methodology against its schema, its own rules and its profile | Always |
| That the sources module computes every series. This **runs the module's code**; no value is computed | `--sources` |
| Against the version that is live: changed content has a new `name`, a series keeps its kind and unit, and a released flow its `series_start` | `--previous` |

Exit code 0 means no errors, 1 errors, 2 that it could not check ([every option](cli.md#cadf-check)). The service checks
the same at its start against what the feed has published, and refuses to serve when a check fails. A profile it does not
know is only a warning, so name yours in `CADF_PROFILES`.

## Publish your own asset class

A profile is a JSON file ([schema](../spec/schema/profile.schema.json)): its name and version, the
asset class, and each metric key with its unit, its kind (point or flow) and the values each of its
dimensions may have.
[`examples/publisher-service/profile.json`](../examples/publisher-service/profile.json) is one.

1. **Name it distinctively**, for example after your organization (`acme-warehouse`). Profile names
   are one flat namespace and an item cites the name and version only, so two profiles with one name
   cannot be told apart. The name has no dot. A plain word for an asset class is for a profile that
   is registered under [`spec/profiles`](../spec/profiles/TEMPLATE.md), where you can propose yours.
2. **Choose its kind.** `public_aggregate` is for numbers over everything the publisher operates; a
   validator then also refuses items that name one security, company, holder or account. A profile
   about single assets uses `restricted`, for which a validator checks the vocabulary and no
   disclosure rule. The [profile template](../spec/profiles/TEMPLATE.md) says more.
3. **Cite it** in each methodology entry (`"profile": "acme-warehouse/0.1"`) with metric keys under
   its name (`acme-warehouse/stock`) and `asset_class` as the profile has it. A key under a DNS name
   you control (`example.com/stock`) is outside the profile's vocabulary, and still follows its
   asset class and disclosure rules.
4. **Name the file in `CADF_PROFILES`**, and pass it to `cadf check --profile`.
5. **Give it to your readers.** The feed does not serve profiles. Publish the file beside your
   documentation: readers pass it to `cadf validate --profile <file>` or
   `followFeed(url, { profiles: [parseProfile(text)] })`. Without it they still verify signatures,
   commitments and anchors, and are told that the profile's rules were not checked.

Once items cite a version of your profile, do not change that version: publish the next one.

### Split a metric by a dimension

Give one key several methodology entries, each with its `dimensions` (`{ "grade": "premium" }`).
Each is a series of its own, with its own release rule. The source is asked for one series at a time
and reads which from `request.dimensions`, as `stock` does in
[`sources.mjs`](../examples/publisher-service/sources.mjs). A series is written
`example-warehouse/stock:grade=premium` in logs, freezes and corrections.

## Several assets or feeds

| You have | Use |
| --- | --- |
| Parts of one whole (grades, regions) | One feed, and a [dimension](#split-a-metric-by-a-dimension) |
| Several assets in one feed | An `asset` on each methodology entry. An item id holds the metric and its dimensions, not the asset, so two assets under one key also need a dimension |
| Assets that stand alone | One feed each, from [one service](several-feeds.md) |
| Feeds of different publishers or networks, or that must not share a process | One `cadf serve` each, with its own `CADF_STATE_DIR`, port and base URL (a path is allowed: `https://feeds.example.com/coffee`) |

## Release cadences

A methodology in CADF 0.3 releases a series `daily` or at `quarter_start`; there is no weekly,
monthly or business-day schedule. The feed still has a snapshot every day: between releases an item
repeats the last released value and says which day it is of
([How the feed works](operating.md#how-the-feed-works)).

- **Data that comes late.** A source that throws `SourceNotReadyError` says "try again later": the
  day waits, and so does every day after it. It never means "there is no value today". A source that
  throws it on weekends stops the feed on the first one.
- **Do not repeat a value yourself.** A source that returns Friday's valuation on Sunday makes an
  item whose `value_as_of` is Sunday, which is not true.
- **Monthly.** A host that calls `runJob` itself can freeze a `daily` series on every day but a month's last
  ([`examples/monthly.ts`](../examples/monthly.ts)).

<details>
<summary>The monthly recipe</summary>

```ts
import { type Methodology, methodologyHash } from "@fairmint/cadf/publisher";
import { effectiveMethodology, type JobDeps } from "@fairmint/cadf/runtime";

export function monthly(
  methodology: Methodology,
  series: readonly string[],
): Pick<JobDeps, "methodology" | "effectiveMethodology" | "methodologyFor"> {
  const held = effectiveMethodology(
    methodology,
    series.map((target) => ({
      feedId: methodology.feed_id,
      kind: "series",
      target,
      frozen: true,
      version: 1,
      reason: "released once a month",
      changedBy: "schedule",
      createdAt: "",
    })),
  );
  return {
    methodology,
    effectiveMethodology: async (asOf) => {
      // A day's cutoff is the midnight that ends it, so a month's last day ends on the 1st.
      const releases = asOf.getUTCDate() === 1;
      // A correction asks with the time it was requested, which is no midnight.
      const isCutoff = asOf.getTime() % 86_400_000 === 0;
      return releases || !isCutoff ? methodology : held;
    },
    methodologyFor: async (sha256) =>
      [methodology, held].find((m) => methodologyHash(m) === sha256) ?? null,
  };
}
```

Spread its result into the job's dependencies (`runJob({ ...monthly(methodology, series), context, alerts }, now)`). The
held days then repeat the month-end number with its own `value_as_of`, and a flow's next period covers the whole month.
Two methodology versions are published, and `next_release_not_before` is null while a series is held, so tell readers the
cadence in the entry's `description`. Correct month-end dates only. `cadf serve` cannot do this.

</details>

**Next:** [deploy it](deploying.md), then [operate it](operating.md). To build the parts into your own service, see
[Publish from your own code](library.md).
