# Run a publisher

`cadf serve` is the reference publisher service: one process that publishes a feed every day and
serves it. It wires what the packages already provide: your methodology file and metric sources,
the publisher and the feed job ([Operating, "The job"](operating.md#the-job)), the Canton anchor
([`CantonDeclarationLedger`](../README.md#anchor-on-canton)) and the feed server
([`createFeedHandler`](operating.md#routes)). Another publisher runs it as it is, or takes its
parts into its own service.

What you bring:

- a **methodology file** ([SPEC 10](../spec/SPEC.md#10-methodology)): the metrics, each a point or a
  flow (`kind`, [SPEC 3.3](../spec/SPEC.md#33-points-and-flows)), and their release rules;
- a **sources module**: a JavaScript module that exports `sources`, one `MetricSource` per
  `source_key` of the methodology, each stating the `kinds` it computes: a point's level at the
  cutoff, or a flow's amount over the period it is given
  ([README, "Write a metric source"](../README.md#write-a-metric-source)). The service refuses to
  start when a metric's kind is not one its source computes.
  A source reads your data: a database, a provider API, or Canton through the Participant Query
  Store;
- a **Canton participant** with a party that signs declarations, the `cadf-declaration` package
  vetted ([`daml/README.md`](../daml/README.md)), and a Ledger JSON API v2 the service can reach;
- a **signing key**: a 32-byte seed, kept in a secrets manager, for ML-DSA-65 (post-quantum, for a
  new feed) or Ed25519.

[`examples/publisher-service`](../examples/publisher-service) has a methodology and a sources
module to start from.

## Quickstart

Try it with no ledger first. Without `CADF_LEDGER_JSON_API_URL` the service is a demo: it signs
with a fresh key, anchors in memory and keeps nothing, so it refuses to start on MainNet.

```sh
npm install @fairmint/cadf
CADF_METHODOLOGY=node_modules/@fairmint/cadf/examples/publisher-service/methodology.json \
CADF_SOURCES=node_modules/@fairmint/cadf/examples/publisher-service/sources.mjs \
CADF_BASE_URL=http://localhost:8080 CADF_FEED_START=2027-01-01 \
  npx cadf serve
npx cadf validate http://localhost:8080
```

From a checkout of this repository, `bun run build`, then run `node dist/cli.js serve` with the
variables above pointed at `examples/publisher-service`.

For a real feed, set the ledger and the key:

```sh
export CADF_LEDGER_JSON_API_URL=https://participant.example.com/api/json-api
export CADF_PUBLISHER_PARTY='example-publisher::1220...'
export CADF_LEDGER_OAUTH_TOKEN_URL=... CADF_LEDGER_OAUTH_CLIENT_ID=... CADF_LEDGER_OAUTH_CLIENT_SECRET=...
export CADF_SIGNING_SEED=$(openssl rand -hex 32)   # generate once, then keep it secret
export CADF_SIGNING_ALG=ml-dsa-65                  # post-quantum; fixed once the feed is live
export CADF_STATE_DIR=/var/lib/cadf               # the store and the archive; back it up
cadf serve
```

The service publishes every day from `CADF_FEED_START` through yesterday, then once at start and
every `CADF_SWEEP_MINUTES` after that: a day whose inputs are not ready (`SourceNotReadyError`) is
tried again on the next sweep. Serve the port behind TLS at `CADF_BASE_URL`, check the feed with
`cadf validate` (add `--ledger` to confirm the head on Canton) and, once it passes, write the
discovery URL to your CNS entry ([steps](#publish-the-discovery-url-to-a-cns-entry)).

## Publish the discovery URL to a CNS entry

A CNS (ANS) entry lets a consumer start from a name, such as `fairmint.unverified.cns`, and check
that the host serves for the party that owns the entry ([SPEC 9.1](../spec/SPEC.md#91-discovery)).
The entry's `url` is the discovery URL, `https://<base>/.well-known/canton-asset-feed.json`, and
its owner must be the party in `CADF_PUBLISHER_PARTY`: the validator whose wallet requests the
entry has to host that party as its wallet user, because the party that pays for the entry owns it.
Creating the entry writes to the ledger and spends Canton Coin, so run it once the feed passes
`cadf validate` and the party and the URL are final. Steps:

1. Pick the name. It must end with `.unverified.<ans>`, the DSO's ANS acronym: `.unverified.cns`
   on the Canton Network.
2. Request the entry from the validator's ANS API as the wallet user that is the publisher party.
   `url` must be an `https` URL (a CADF consumer requires it) of at most 255 characters;
   `description` is free text of at most 140:

   ```sh
   curl -sS -X POST "$VALIDATOR_URL/api/validator/v0/entry/create" \
     -H "authorization: Bearer $WALLET_USER_TOKEN" -H "content-type: application/json" \
     -d '{"name":"fairmint.unverified.cns","url":"https://feed.example.com/.well-known/canton-asset-feed.json","description":"CADF feeds"}'
   ```

   With `@fairmint/canton-node-sdk`, `validatorClient.createAnsEntry({ name, url, description })`
   makes the same call. The answer has `entryContextCid` and `subscriptionRequestCid`.
3. Pay. The request is a subscription: in the validator wallet (Subscriptions), accept the request
   `subscriptionRequestCid` and pay the first period in Canton Coin. The entry exists only after
   the payment, and it runs out unless the subscription renews, so keep the wallet funded. A
   consumer refuses an expired entry.
4. Check from outside, with a Scan API you trust:

   ```sh
   cadf validate --cns fairmint.unverified.cns --scan-url https://scan.sv-1.example.net
   ```

   It must pass, including the check that discovery's publisher is the entry's owner. The
   reference service does not write the name into discovery (`publisher.cns_name`); a publisher
   that does must use the entry's exact name, which a consumer then also checks.

The validator's ANS API only creates and lists entries; it cannot change an entry's `url`. To move
the feed, keep the old URL serving (or redirecting) until the entry lapses and request it again, or
request a new name.

## Docker

The [`Dockerfile`](../Dockerfile) builds the service from this repository and runs `cadf serve`.
Mount a volume at `CADF_STATE_DIR` (`/var/lib/cadf`) so the store survives a restart, and put your
methodology and sources module in the image or mount them. Either way they go under `/app`: the
image links `@fairmint/cadf` into `/app/node_modules`, so a sources module elsewhere cannot import
it.

```sh
docker build -t cadf .
docker run -p 8080:8080 -v cadf-state:/var/lib/cadf -v "$PWD/feed:/app/feed:ro" \
  -e CADF_METHODOLOGY=feed/methodology.json -e CADF_SOURCES=feed/sources.mjs --env-file .env cadf
```

`/healthz` answers 200 while the process is up; it says nothing about the last run, which the logs
carry as JSON lines (`cadf snapshot` for each snapshot, `cadf job failed` when a run fails).

## Configuration

| Variable | Meaning |
| --- | --- |
| `CADF_METHODOLOGY` | Path of the methodology JSON file (required). To change it, give the file a new `name`: a name already published with other content is refused ([Methodology changes](operating.md#methodology-changes)) |
| `CADF_SOURCES` | Path of the sources module (required). It exports `sources`, or a default export, either an object of sources or a function of the environment returning one |
| `CADF_BASE_URL` | The feed's public root, which items name (required). A path is allowed (`https://example.com/cadf`) |
| `CADF_FEED_START` | First snapshot date, `YYYY-MM-DD` (required) |
| `CADF_NETWORK` | `devnet` (default), `testnet`, `mainnet` or `localnet` |
| `CADF_MODE` | `root` (default) or `full` ([SPEC 6](../spec/SPEC.md#6-declaration-and-anchor)) |
| `CADF_LEDGER_JSON_API_URL` | Ledger JSON API v2 of the participant. Absent: demo |
| `CADF_PUBLISHER_PARTY` | The publisher party, sole signatory of each declaration (required with a ledger) |
| `CADF_LEDGER_TOKEN`, or `CADF_LEDGER_OAUTH_TOKEN_URL` with `_CLIENT_ID` and `_CLIENT_SECRET` (optional `_AUDIENCE`, `_SCOPE`) | The credentials, as for [`cadf validate --ledger`](../README.md#validate-a-feed); neither for an open local ledger |
| `CADF_SIGNING_ALG` | `ed25519` (default) or `ml-dsa-65` ([SPEC 7](../spec/SPEC.md#7-signatures) recommends it for a new feed). Like the seed, do not change it on a live feed |
| `CADF_SIGNING_SEED` | Seed of the signing key, 64 hex characters (required with a ledger). Do not change it: the service lists only the key of this seed, so a new seed would leave earlier items without a listed key. Rotating a key means a library host that also lists the retired key ([SPEC 7](../spec/SPEC.md#7-signatures)) |
| `CADF_OBSERVERS` | Observer parties of each declaration, comma-separated; no party twice, never the publisher |
| `CADF_DISPLAY_NAME`, `CADF_FEED_TITLE` | Names shown in discovery and the Atom feed |
| `CADF_STATE_DIR` | Where the store and the archive live (default `./cadf-state`) |
| `CADF_HOST`, `CADF_PORT` | Listen address (default `0.0.0.0:8080`) |
| `CADF_SWEEP_MINUTES` | Minutes between job runs (default 60, at most 35791: about 24.8 days) |
| `CADF_SETTLE_SECONDS` | How long after publishing a snapshot reaches feed pages (default 120; [`ServingConfig.settleSeconds`](operating.md#routes)) |
| `CADF_CORS` | `1` to let browsers on any origin read the feed |

The service reads the whole configuration at start and lists every problem at once.

## What the service keeps, and what it leaves to you

The state directory holds the store (`store.json`, rewritten after every write, so a saved step
survives a crash, and a write it cannot save is rolled back before the next sweep retries) and the
archive (one file per object, never overwritten). That fits one instance
and a feed of years of daily snapshots. A publisher that runs several instances, or wants the
store in its own database, implements `Store` for the job and `PublicFeedReader` for the server over
it, as the in-memory ones model, tests them with `storeContract`
([Operating, "The job"](operating.md#the-job)), and passes them to `runJob` and `createFeedHandler`
in its own service.

Back up the state directory after each run. The store holds the only copy of the salts and the log's
saved steps, and an older copy cannot continue a feed: the run then fails with `store_behind_ledger`
([Restoring the store](operating.md#restoring-the-store)). Keep the host's clock synchronized (NTP):
an item released after its declaration's record time fails validation for good
([Clocks](operating.md#clocks)). After a change of the key, the methodology or the state, run
`cadf validate --since start` against the feed.

It leaves out what a deployment decides for itself:

- **Freezes and corrections.** The service takes no operator requests. Hold a metric by setting
  `rule.freeze` (or a tag in `freeze_tags`) in a new methodology file and restarting; an operator
  console that files freezes and corrections wraps `FreezeStore` and `CorrectionQueue`
  ([Operating, "Freezes"](operating.md#freezes)).
- **Alert delivery.** Alerts go to the log through `logAlertSink`, which leaves restricted values
  and error messages out and names each failure by its
  [code](operating.md#error-codes), step, source and series. Route the log to your channel, or wrap `AlertSink` for one.
- **A small active set.** Before every write the anchor lists the publisher party's active
  declarations through `/v2/state/active-contracts`, the plain HTTP endpoint, which refuses an
  answer longer than the participant's `http-list-max-elements-limit` (200 by default, HTTP 413).
  A feed keeps one active declaration, so the limit counts the party's feeds, not its days; past it anchoring fails, never silently. A publisher beyond it gives
  `CantonDeclarationLedger` a `DeclarationLedgerApi` that reads the streaming endpoint.
- **One instance per feed.** Runs must not overlap. The service runs one at a time, but a second
  process on the same state would fork the log; the store refuses that, and the run fails.

## From a library

`cadf serve` is `startService` in `src/service/` around `runJob`, `createFeedHandler` and
`CantonDeclarationLedger`, a few hundred lines. A publisher with its own process model, scheduler or
store uses those three directly, as [`examples/publish-and-serve.ts`](../examples/publish-and-serve.ts)
does.
