# Deploy a publisher

[Docs](README.md) › [Run a publisher](publishing.md) › Deploy

From the [quickstart](publishing.md#quickstart) to a feed on Canton. Do it on DevNet first, with the files you mean to use
and a `feed_id` of its own.

```mermaid
flowchart LR
  dar["1. Vet the<br/>contract package"] --> run["2. Set the ledger<br/>and the key"]
  run --> check["3. Validate<br/>with --ledger"]
  check --> name["4. Point a CNS name<br/>at it (optional)"]
  check --> watch["5. Monitor<br/>and back up"]
```

## Get the DAR

The declaration is a contract of the `cadf-declaration` package. Your participant and every observer's must have vetted
it.

1. Download the DAR from the [GitHub release](https://github.com/Fairmint/cadf/releases) tagged `daml-v<version>`. The npm
   package does not hold it.
2. Compare its SHA-256 with the table in [`daml/README.md`](../daml/README.md#released-dar), which also says how to build
   the same bytes yourself.
3. Upload it to the participant.

## Run it for real

Set the ledger and the key:

```sh
export CADF_LEDGER_JSON_API_URL=https://participant.example.com/api/json-api
export CADF_PUBLISHER_PARTY='example-publisher::1220...'
export CADF_LEDGER_OAUTH_TOKEN_URL=... CADF_LEDGER_OAUTH_CLIENT_ID=... CADF_LEDGER_OAUTH_CLIENT_SECRET=...
export CADF_SIGNING_SEED=$(openssl rand -hex 32)   # generate once, then keep it secret
export CADF_SIGNING_ALG=ml-dsa-65                  # post-quantum
export CADF_STATE_DIR=/var/lib/cadf               # back it up
cadf serve
```

The service publishes a snapshot every `CADF_EVERY` from `CADF_FEED_START` on, each once its `as_of` has passed. It looks
for them at its start and then every `CADF_SWEEP_MINUTES`. Serve the port behind TLS at `CADF_BASE_URL`. Then check the feed, its head on Canton included
([the variables `--ledger` reads](cli.md#on-canton)):

```sh
cadf validate https://feed.example.com --since start --ledger
```

Run the same command after a change of the key, the methodology or the state, and
[on a schedule](cli.md#on-a-schedule).

If someone else runs the participant and you want to keep the party's key, see [Hold your party's key yourself](own-party-key.md).

## Docker

`ghcr.io/fairmint/cadf` is the service as an image, for `linux/amd64` and `linux/arm64`. Each npm release
has the tag of its version, and `latest` is the newest: name a version in production.
It runs `cadf serve`; the [`Dockerfile`](../Dockerfile) builds the same image (`docker build -t cadf .`).
To see it work, serve the example feed with no ledger, as in the [quickstart](publishing.md#quickstart):

```sh
docker run --rm --name cadf -p 8080:8080 \
  -e CADF_METHODOLOGY=examples/publisher-service/methodology.json \
  -e CADF_PROFILES=examples/publisher-service/profile.json \
  -e CADF_SOURCES=examples/publisher-service/sources.mjs \
  -e CADF_BASE_URL=http://localhost:8080 -e CADF_FEED_START=2026-12-01 -e CADF_SETTLE_SECONDS=0 \
  ghcr.io/fairmint/cadf
```

For a feed of your own, mount a volume at `CADF_STATE_DIR` (`/var/lib/cadf`) so the store survives a restart, and put your
methodology, profile and sources module in the image or mount them. Either way they go under `/app`:
the image links `@fairmint/cadf` into `/app/node_modules`, so a sources module elsewhere cannot
import it.

```sh
docker run --name cadf -p 8080:8080 -v cadf-state:/var/lib/cadf -v "$PWD/feed:/app/feed:ro" \
  -e CADF_METHODOLOGY=feed/methodology.json -e CADF_PROFILES=feed/profile.json \
  -e CADF_SOURCES=feed/sources.mjs --env-file .env ghcr.io/fairmint/cadf:0.22.0
docker exec cadf cadf requests
```

On SIGTERM the service asks the run in progress to end, waits up to 8 seconds for it and for the
sources module's `close`, and exits; the next start goes on from the last saved step. `docker stop` waits 10 seconds by default.
During its start the service exits at once.

`docker buildx imagetools inspect ghcr.io/fairmint/cadf:0.22.0 --format '{{ json .Provenance }}'` shows which
commit an image was built from, and how.

## Monitoring

| Watch | For |
| --- | --- |
| `GET /healthz` | Liveness: 200 while the process is up, whatever became of the last run |
| `GET /status` | Whether the feed keeps up. Alert when `snapshots_behind` stays above 0 for longer than your data normally takes, and when `finished_at` is older than a few sweeps |
| The log | JSON lines: `cadf snapshot` for each snapshot, and an error line with a [code](troubleshooting.md#error-codes) for a failure |

```json
{
  "feed_id": "coffee",
  "started_at": "2027-01-05T09:12:44Z",
  "running_since": null,
  "last_run": {
    "started_at": "2027-01-06T00:12:44Z",
    "finished_at": "2027-01-06T00:12:51Z",
    "result": "ok"
  },
  "newest_published": "2027-01-06T00:00:00Z",
  "snapshots_behind": 0
}
```

`result` is `ok`, `waiting` (a snapshot's inputs are not ready), `failed` or `stopped`. `snapshots_behind` counts the snapshots
that are due and not done.

<details>
<summary>What the endpoints and the log leave out, and long runs</summary>

- `/status` is on the service's own origin, not under the path of `CADF_BASE_URL`, and holds no error text, value or
  waiting reason. With several feeds, a feed whose storage fails or takes longer than two seconds repeats its last
  `newest_published` (null when it knew none), and the log has a warning with its `feedId`.
- An error line names a failure by its code, step, source and series, never by its message, which can quote source
  data. To see messages, as `errorMessage`, set `CADF_LOG_ERROR_DETAIL=1` where the log is as protected as the data.
- `cadf sweep still running` appears every ten minutes of a long run.
- A line that cannot be written (a full disk) is lost, stderr says so, and the service goes on and logs again when it can.

</details>

## Backup and recovery

Everything the service must not lose is in `CADF_STATE_DIR`. **Back it up after each run**, with the service stopped or
as an atomic snapshot of the volume: a file-by-file copy taken while the service writes can be of two moments.

| Path | What |
| --- | --- |
| `store/` | One file per snapshot and an index: salts, true values, the log. The only copy |
| `archive/` | Each published object, never overwritten. The feed is served from it: a reader that meets a missing object holds back the items of that snapshot |
| `corrections.json`, `freezes.json`, `requests/` | What operators asked for, and what became of it |
| `methodologies/`, `keys/` | Every methodology text and public key the service was started with |
| `service.json` | What the running service was started with, for the operator commands |
| `service-feeds.json`, `feeds/` | Only with [several feeds](several-feeds.md): where each feed is, and the feeds' own directories, each with all of the above |

> [!WARNING]
> The directory is restricted: the store holds true values. It holds no private key. Let only the service's user read it
> (`chmod 700`): each write makes new files with the process's `umask`, so a file you restrict by itself does not stay so.

- **An older copy cannot continue a feed.** The snapshot it misses would be made again with other salts. The service sees that
  the ledger is ahead and stops with `store_behind_ledger` ([Restoring the store](troubleshooting.md#restoring-the-store)).
- **One process per state directory.** Stop the old instance before you start the new one (in Kubernetes, the `Recreate`
  strategy and one replica). There is no lock.
- **Keep the clock synchronized** (NTP). An item released after its declaration's record time fails validation for good
  ([Clocks](troubleshooting.md#clocks)).

<details>
<summary>How writes survive a crash</summary>

A file is written beside its place, synced and renamed, and the index comes last, so a crash or a power cut at any point
leaves a state the next start continues from. A `.tmp` file left behind is not used and may be deleted while the service
is stopped.

Before each write the store checks that the files are as it left them; otherwise the write fails with
`StoreChangedError`, and the store reads the files again. A change made between that check and the write is not seen.

</details>

## Rotate the signing key

Readers verify an old item with the key that signed it, so the feed must serve that key for as long
as it serves the item. The service refuses to start when published items, or signed ones that the next run
publishes, were signed with a key it would no longer list. To change the key, also from Ed25519 to ML-DSA-65:

1. Wait until nothing is unfinished: `/status` shows `snapshots_behind` 0 and the last run `ok`. A
   snapshot that is anchored and not yet signed needs the old key, and the service refuses a new one
   until it is published.
2. Stop the service, set the new `CADF_SIGNING_SEED` (and `CADF_SIGNING_ALG`), and start it. It
   refuses, and prints the entry for the old key, ready to paste.
3. Save that JSON array as a file, name the file in `CADF_RETIRED_KEYS`, and start again. Keep the
   entry for the life of the feed, and add to the array at the next rotation. The new key needs no
   entry; one that you list must have a `valid_from` that is not later than the start.
4. `cadf validate --since start`: old and new items verify.

Never give another key an id that was used before, on any feed: a reader that keeps its state refuses
the feed for it ([SPEC 7](../spec/SPEC.md#7-signatures)).

A changed seed is never taken for a rotation by itself, because a mistyped one looks the same. If
the old key leaked, rotate in the same way: what protects the items it signed is their anchor on
Canton, not its signature ([SPEC 7](../spec/SPEC.md#7-signatures)).

## Keep the key in a KMS

`startService` takes any `Signer`, so the private key can stay in a key service. The publisher asks it for one signature per item, and
one more per snapshot: a trial, before it writes to the ledger.
[`examples/kms-signer.ts`](../examples/kms-signer.ts) is one for AWS KMS, with the service started
over it. It is tested with a stand-in client and **not against a live KMS**: try it with your key on
DevNet first.

| CADF `alg` | Key spec | Signing algorithm |
| --- | --- | --- |
| `ml-dsa-65` | `ML_DSA_65` | `ML_DSA_SHAKE_256` |
| `ed25519` | `ECC_NIST_EDWARDS25519` | `ED25519_SHA_512` |

- Ask with `MessageType: "RAW"`. Do **not** use `ED25519_PH_SHA_512`: it signs a hash of the
  message, which is another signature scheme, and every reader refuses the result.
- KMS signs at most 4,096 bytes as `RAW`. A signed item is about 1,500 bytes; long URLs, ids and
  dimensions add to it. An item too long fails after its snapshot is anchored, so check the size of
  yours on DevNet.
- The example signs a test message at its start and verifies it, so a wrong key, algorithm or
  permission stops the service before the first anchor.

## Publish the discovery URL to a CNS entry

A CNS (Canton Name Service, or ANS) entry lets a reader start from a name, such as `example.unverified.cns`, and check that
the host serves for the party that owns the entry ([SPEC 9.1](../spec/SPEC.md#91-discovery)).

> [!NOTE]
> Creating the entry writes to the ledger and spends Canton Coin. Do it once the feed passes `cadf validate` and the party
> and the URL are final: an entry's `url` cannot be changed.

The entry's owner must be the party in `CADF_PUBLISHER_PARTY`: the validator whose wallet requests the entry has to host
that party as its wallet user, because the party that pays for the entry owns it.

1. Pick the name. It must end with `.unverified.<ans>`, the DSO's ANS acronym: `.unverified.cns`
   on the Canton Network.
2. Request the entry from the validator's ANS API as the wallet user that is the publisher party.
   `url` must be an `https` URL (a CADF consumer requires it) of at most 255 characters;
   `description` is free text of at most 140:

   ```sh
   curl -sS -X POST "$VALIDATOR_URL/api/validator/v0/entry/create" \
     -H "authorization: Bearer $WALLET_USER_TOKEN" -H "content-type: application/json" \
     -d '{"name":"example.unverified.cns","url":"https://feed.example.com/.well-known/canton-asset-feed.json","description":"CADF feeds"}'
   ```

   The answer has `entryContextCid` and `subscriptionRequestCid`.
3. Pay. The request is a subscription: in the validator wallet (Subscriptions), accept the request
   `subscriptionRequestCid` and pay the first period in Canton Coin. The entry exists only after
   the payment, and it runs out unless the subscription renews, so keep the wallet funded. A
   consumer refuses an expired entry.
4. Check from outside, with a Scan API you trust:

   ```sh
   cadf validate --cns example.unverified.cns --scan-url https://scan.sv-1.example.net
   ```

   It must pass, including the check that discovery's publisher is the entry's owner. The
   reference service does not write the name into discovery (`publisher.cns_name`); a publisher
   that does must use the entry's exact name, which a consumer then also checks.

To move the feed, keep the old URL serving (or redirecting) until the entry lapses and request it again, or request a new
name. The validator's ANS API only creates and lists entries.

## Configuration

| Variable | Meaning |
| --- | --- |
| `CADF_METHODOLOGY` | Path of the methodology JSON file (required). To change it, give the file a new `name`: a name already published with other content is refused ([Methodology changes](operating.md#methodology-changes)) |
| `CADF_SOURCES` | Path of the sources module (required). It exports `sources` (or a default export): an object of sources, or a function of the environment, async or not, that returns one. An optional `close` export is called when the service stops, after the run ended or was given up, and when the start fails, also in the function itself; if it fails, that is only logged. With [several feeds](several-feeds.md) it is also called after each call of the function that failed, and the function is not called again before that `close` has ended, so it must end, and the function must open anew what it ends: `pool = new Pool()`, not `pool ??= new Pool()`. It is not called when the function has not ended by the time the service gives up waiting |
| `CADF_PROFILES` | Files of the profiles the package does not ship, comma-separated. The methodology is checked against them at start ([Your own asset class](publishing.md#publish-your-own-asset-class)) |
| `CADF_BASE_URL` | The feed's public root, which items name (required). A path is allowed (`https://example.com/cadf`) |
| `CADF_FEED_START` | The first snapshot's `as_of` (required): an instant such as `2027-01-01T06:00:00Z`, or a date, which means its midnight UTC |
| `CADF_EVERY` | The time between snapshots: `PT1H`, `P1D` (default), `P1W`, `P1M` and so on, counted from `CADF_FEED_START` |
| `CADF_UPDATE_POLICY`, `CADF_MAX_INTERVAL` | What readers should expect, in discovery: when the feed publishes, in words, and the longest silence, such as `P1D`. The first defaults to a sentence made of `CADF_EVERY` and `CADF_FEED_START` |
| `CADF_ACCESS` | `public` or `restricted`: who can read the feed, stated in discovery. The service itself restricts nobody |
| `CADF_REPLACES` | The feed this one continues, as JSON: `{"feed_id": "old-feed"}`, with `discovery_url`, `log_size` and `log_root` when known ([SPEC 9.1](../spec/SPEC.md#91-discovery)) |
| `CADF_NETWORK` | `devnet` (default), `testnet`, `mainnet` or `localnet` |
| `CADF_MODE` | The publication mode, `root` or `full` ([SPEC 5.6](../spec/SPEC.md#56-modes)). Unset, this service publishes in `root` mode; the standard names no default |
| `CADF_LEDGER_JSON_API_URL` | Ledger JSON API v2 of the participant. Absent: demo |
| `CADF_PUBLISHER_PARTY` | The publisher party, sole signatory of each declaration (required with a ledger) |
| `CADF_LEDGER_TOKEN`, or `CADF_LEDGER_OAUTH_TOKEN_URL` with `_CLIENT_ID` and `_CLIENT_SECRET` (optional `_AUDIENCE`, `_SCOPE`) | The credentials, as for [`cadf validate --ledger`](cli.md#on-canton); neither for an open local ledger, which needs `CADF_LEDGER_USER_ID` instead (any name) |
| `CADF_LEDGER_PARTY_SEED`, `CADF_LEDGER_SYNCHRONIZER_ID` | Only when you hold the publisher party's key yourself: its seed, 64 hex characters, and the synchronizer to sign for ([Hold your party's key yourself](own-party-key.md)). Never the seed in `CADF_SIGNING_SEED` |
| `CADF_SIGNING_ALG` | `ed25519` (default) or `ml-dsa-65` ([SPEC 7](../spec/SPEC.md#7-signatures)). On a live feed, changing it is [a key rotation](#rotate-the-signing-key) |
| `CADF_SIGNING_SEED` | Seed of the signing key, 64 hex characters (required with a ledger). On a live feed, changing it is [a key rotation](#rotate-the-signing-key) |
| `CADF_RETIRED_KEYS` | File with a JSON array of the keys that signed earlier items ([Rotate the signing key](#rotate-the-signing-key)) |
| `CADF_OBSERVERS` | Observer parties of each declaration, comma-separated; no party twice, never the publisher |
| `CADF_DISPLAY_NAME`, `CADF_FEED_TITLE` | Names shown in discovery and the Atom feed |
| `CADF_STATE_DIR` | Where the service keeps everything it must not lose (default `./cadf-state`; [Backup and recovery](#backup-and-recovery)) |
| `CADF_HOST`, `CADF_PORT` | Listen address (default `0.0.0.0:8080`) |
| `CADF_SWEEP_MINUTES` | Minutes between job runs (default 60, or `CADF_EVERY` when that is shorter; at most 35791: about 24.8 days) |
| `CADF_SOURCE_TIMEOUT_SECONDS` | How long one answer of a source may take before the snapshot fails and is tried again at the next sweep (default 300; 0 for no limit) |
| `CADF_SETTLE_SECONDS` | How long after publishing a snapshot reaches feed pages (default 120; [`ServingConfig.settleSeconds`](library.md#routes)) |
| `CADF_CORS` | `1` to let browsers on any origin read the feed |
| `CADF_FEEDS` | A JSON file of several feeds, in place of `CADF_METHODOLOGY` and `CADF_SOURCES` ([Several feeds in one service](several-feeds.md)) |
| `CADF_LOG_ERROR_DETAIL` | `1` to log error messages, their causes and waiting reasons. Restricted: a message can quote source data, so set it only where the log is as protected as that data |

The service reads the whole configuration at start and lists every problem at once. It logs when
the first snapshot will be published if `CADF_FEED_START` has not passed yet, and how long after publishing a
snapshot reaches feed pages.

**Next:** [operate the feed](operating.md), or [replace parts of the service](library.md#extend-the-service) with your own.
