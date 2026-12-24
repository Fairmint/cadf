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
| Profile | A JSON file: the vocabulary of your kind of asset ([SPEC 11](../spec/SPEC.md#11-profiles)). The package ships [`equity-aggregate`](../spec/profiles/equity-aggregate/README.md); for anything else [write your own](#publish-your-own-asset-class) | [`profile.json`](../examples/publisher-service/profile.json) |
| Sources module | JavaScript that computes each value from your database, an API or Canton ([how to write one](library.md#write-a-metric-source)) | [`sources.mjs`](../examples/publisher-service/sources.mjs) |
| For a real feed | A signing key, and a Canton participant with a party of yours ([Deploy a publisher](deploying.md)) | |

> [!IMPORTANT]
> Whoever can reach the feed can read all of it, and its archives are permanent. Publish aggregates, never the records
> behind them.

## Quickstart

[`examples/publisher-service`](../examples/publisher-service) publishes an illustrative warehouse
of coffee: the stock at midnight, in two grades, and what was shipped since the midnight before. Try it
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

- **The start date.** A snapshot is published once its `as_of` has passed. This feed starts at midnight UTC three days ago
  and publishes every day, so the log has four `cadf snapshot` lines, the last for this midnight. `CADF_EVERY=PT1H` would
  publish every hour.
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
   about single assets uses `general`, for which a validator checks the vocabulary and no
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
`example-warehouse/stock:grade=premium` in freezes and corrections, and with its asset when the feed has several under one
key (`example-warehouse/stock:registry-scoped/example%3Acoffee:grade=premium`), as logs always write it.

## Several assets or feeds

| You have | Use |
| --- | --- |
| Parts of one whole (grades, regions) | One feed, and a [dimension](#split-a-metric-by-a-dimension) |
| Several assets in one feed | An entry for each, with its own `asset`: the asset is part of the series, so they can share a metric key. The source reads which from `request.asset` |
| Assets that stand alone | One feed each, from [one service](several-feeds.md) |
| Feeds of different publishers or networks, or that must not share a process | One `cadf serve` each, with its own `CADF_STATE_DIR`, port and base URL (a path is allowed: `https://feeds.example.com/coffee`) |

## How often to publish

Two things are yours to choose, and separate:

| | Set with | Examples |
| --- | --- | --- |
| How often the feed has a snapshot | `CADF_EVERY` | `P1D` (the default), `PT1H`, `P1M` |
| How often one metric gets a new value | Its rule's `schedule`, with `every` and `from` | `{"every": "P1M", "from": "2027-01-01T00:00:00Z"}` |

A metric with no `schedule` gets a new value in every snapshot. Between two releases, an item repeats the last value, with
its `value_as_of` and, for a flow, its period.

- **Data that comes late?** The source returns `null` until it is there. Then the next snapshot releases it, or
  [a correction](operating.md#corrections) puts it in the snapshot it belongs to.
- **Only when something changes?** Call `runSnapshot` [from your own code](library.md#run-the-feed-job) when it does. A reader then can't tell a
  quiet feed from a stopped one, so say how you publish in `CADF_UPDATE_POLICY`. If you can promise a longest silence,
  put it in `CADF_MAX_INTERVAL`.
- **No value for a metric?** The source returns `null`. The other metrics go out, and this one repeats its last release,
  or is left out when it has none. A source that throws stops the snapshot, and the service tries again.
- **Do not date an old value as new.** A source that has only Friday's valuation on Sunday returns `null`: the item then
  repeats Friday's value with Friday's `value_as_of`.

<details>
<summary>What frequency costs on Canton</summary>

Each snapshot is one transaction, of about 4 kB however many items it has in `root` mode. A participant pays for traffic
by the byte. At $60 per MB, a price the network sets and can change, that is roughly:

| A snapshot every | A year |
| --- | --- |
| Day | $90 |
| Hour | $2,200 |
| Minute | $130,000 |

CADF is not a price oracle: it is for readers off the ledger, not for contracts that need a price in a transaction.

</details>

**Next:** [deploy it](deploying.md), then [operate it](operating.md). To build the parts into your own service, see
[Publish from your own code](library.md).
