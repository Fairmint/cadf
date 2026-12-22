# Run a publisher

`cadf serve` is the reference publisher service: one process that publishes a feed every day, or
[several](#several-feeds-in-one-service), and serves it. It wires what the packages already provide: your methodology file and metric sources,
the publisher and the feed job ([Operating, "The job"](operating.md#the-job)), the Canton anchor
([`CantonDeclarationLedger`](library.md#anchor-on-canton)) and the feed server
([`createFeedHandler`](operating.md#routes)). Run it as it is, or
[start it from your own code](#extend-the-service) with some of its parts replaced. New to CADF? Read
[CADF in one page](concepts.md) first.

What you bring:

- a **methodology file** ([SPEC 10](../spec/SPEC.md#10-methodology)): the metrics, each a point or a
  flow (`kind`, [SPEC 3.3](../spec/SPEC.md#33-points-and-flows)), and their release rules;
- a **profile** ([SPEC 11](../spec/SPEC.md#11-profiles)): the vocabulary of the asset class, with
  units and dimensions. The package ships `equity/0.1`; for anything else,
  [write your own](#publish-your-own-asset-class);
- a **sources module**: a JavaScript module that exports `sources`, one `MetricSource` per
  `source_key` of the methodology, each stating the `kinds` it computes: a point's level at the
  cutoff, or a flow's amount over the period it is given
  ([Write a metric source](library.md#write-a-metric-source)). A source reads your data:
  a database, a provider API, or Canton through the Participant Query Store;
- a **Canton participant** with a party that signs declarations, the `cadf-declaration` package
  vetted ([Get the DAR](#get-the-dar)), and a Ledger JSON API v2 the service can reach;
- a **signing key**: a 32-byte seed kept in a secrets manager, or a key in
  [a key service](#keep-the-key-in-a-kms), for ML-DSA-65 (post-quantum, for a new feed) or Ed25519.

The SDK publishes public items only (`privacy.visibility` is `public`): everything in the feed is
for everyone. A profile may define restricted items, but the publisher here does not make them.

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

The feed starts three days ago, because a day is published once it is over: a feed that starts
today has its first items tomorrow, after 00:00 UTC. `CADF_SETTLE_SECONDS=0` shows a snapshot as
soon as it is published. A real feed keeps the default of two minutes, so that a reader's cursor
never passes a snapshot that is still being saved. The log has one `cadf snapshot` line for each of
the three days.

The commands are for a POSIX shell; on Windows, use Git Bash or WSL.

In a second terminal, in the same directory, read every page of the feed and check it:

```sh
npx cadf validate http://localhost:8080 --since start \
  --profile node_modules/@fairmint/cadf/examples/publisher-service/profile.json
```

It ends with `RESULT: PASS` and exits 0. `--profile` gives the validator the rules of a profile
the package does not ship; without it they are skipped with a warning.

From a checkout of this repository, `bun run build`, point the variables at
`examples/publisher-service`, and run `node dist/cli.js` in place of `npx cadf`.

## Check before you deploy

Published items are anchored and cannot be changed, so a wrong unit or a wrong kind costs a new
metric key. `cadf check` finds such mistakes in the files, before anything is published:

```sh
cadf check methodology.json --profile profile.json --sources sources.mjs --previous live.json
```

It checks the methodology against its schema, its own rules and its profile. `--sources` also loads
the module, **which runs its code** and its factory with your environment, and checks that it
computes every series; no value is computed. `--previous` names the version that is live now, and
checks what must hold between the two: changed content has a new `name`, a series keeps its kind and
unit, and a released flow keeps its `series_start`. Exit code 0 means no errors, 1 errors, 2 that it
could not check; `--json` prints one document for CI ([every option](cli.md#cadf-check)).

The service checks the same at its start, and refuses to serve when a check fails. In place of
`--previous` it compares the file with what the feed has published: its name, and each series' kind,
unit and `series_start`. A profile it does not know is only a warning, so name yours in `CADF_PROFILES`.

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

The service publishes every day from `CADF_FEED_START` through yesterday, at its start and then
every `CADF_SWEEP_MINUTES`. Serve the port behind TLS at `CADF_BASE_URL`, check the feed with
`cadf validate --since start` (add `--ledger` to confirm the head on Canton) and, once it passes,
write the discovery URL to your CNS entry ([steps](#publish-the-discovery-url-to-a-cns-entry)).

Try it on DevNet first with the methodology, the profile and the sources you mean to use, and a
`feed_id` of its own.

### Get the DAR

The declaration is a contract of the `cadf-declaration` package, which your participant and every
observer's participant must have vetted. The npm package does not hold the DAR. Download it from the
[GitHub release](https://github.com/Fairmint/cadf/releases) tagged `daml-v<version>`, compare its
SHA-256 with the table in [`daml/README.md`](../daml/README.md), and upload it to the participant.
That page also says how to build the same bytes yourself.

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

- **Parts of one whole** (grades, regions): one feed, and a dimension.
- **Several assets in one feed**: a methodology entry can have an `asset` of its own. An item id
  holds the metric and its dimensions, not the asset, so two assets under one key need a dimension
  to tell them apart.
- **Assets that stand alone**: one feed each, published by one service: the next section.
- **Feeds of different publishers or networks**, or that must not share a process: one `cadf serve`
  each, with its own `CADF_STATE_DIR`, port and base URL (a path is allowed:
  `https://feeds.example.com/coffee`). They can share the signing seed: the key's id includes the
  feed's.

## Several feeds in one service

One `cadf serve` can publish several feeds of one publisher: one base URL, one discovery document
that lists them all, one process. `CADF_FEEDS` names a JSON file that says what is each feed's own;
the other variables hold for all of them. With the package installed as in the
[quickstart](#quickstart), this publishes coffee from three days ago and tea from yesterday:

```sh
export EXAMPLE=node_modules/@fairmint/cadf/examples/publisher-service
day() { node -p "new Date(Date.now() - $1 * 864e5).toISOString().slice(0, 10)"; }
cat > feeds.json <<EOF
{
  "feeds": {
    "coffee": {
      "methodology": "$EXAMPLE/methodology.json",
      "profiles": ["$EXAMPLE/profile.json"],
      "sources": "$EXAMPLE/sources.mjs",
      "feed_start": "$(day 3)",
      "feed_title": "Coffee in our warehouses"
    },
    "tea": {
      "methodology": "$EXAMPLE/tea-methodology.json",
      "profiles": ["$EXAMPLE/profile.json"],
      "sources": "$EXAMPLE/sources.mjs",
      "feed_start": "$(day 1)",
      "feed_title": "Tea in our warehouses"
    }
  }
}
EOF
npx cadf check --feeds feeds.json
export CADF_FEEDS=feeds.json CADF_BASE_URL=http://localhost:8080 CADF_SETTLE_SECONDS=0
npx cadf serve
```

In a second terminal, one command reads and checks both feeds:

```sh
npx cadf validate http://localhost:8080 --since start \
  --profile node_modules/@fairmint/cadf/examples/publisher-service/profile.json
```

Each member of `feeds` is a feed id, as its methodology has it. A member of a feed is the name of a
[variable](#configuration) in lower case without `CADF_`, and means the same:

| Member | Meaning |
| --- | --- |
| `methodology`, `sources` | Required. Two feeds may name one sources module, also through a symbolic link; it is loaded once, and they share what its factory returns |
| `feed_start` | Required, here or in `CADF_FEED_START` |
| `profiles` | A list of files |
| `feed_title`, `mode`, `signing_alg`, `retired_keys`, `sweep_minutes`, `settle_seconds`, `source_timeout_seconds` | As the variables |
| `signing_seed_env` | The **name** of the variable that holds this feed's seed, for a key of its own. A seed is never written in the file |
| `state_dir` | Where this feed keeps its state, taken from `CADF_STATE_DIR`. Default `feeds/<feed_id>` |

What a feed leaves out comes from the variable, so one `CADF_SIGNING_SEED` can sign for every feed,
each under a key id of its own. `CADF_METHODOLOGY`, `CADF_SOURCES` and `CADF_FEED_TITLE` are refused.
The base URL, the ledger, the publisher party, the network and the observers are the publisher's, so
they are the same for every feed. The other paths in the file are relative to the file.

Two feeds need methodology names of their own, because `/methodology/<name>` serves one document. So the
start is also refused for a name that another feed has decided a day or a correction under, published or
not, or that an operator freeze can give it (`<name>.freeze-` and 12 hex digits, with a longer `<name>` cut
to 108 characters). Discovery serves one entry for each key. So several feeds can list one key in
`retired_keys` with the same entry, but a key that a feed signs with and does not list itself can be in no
other feed: its `valid_from` changes when the feed first publishes.

**One feed does not stop another.** Each has its own state directory, job and schedule. A source that
fails, waits or hangs, or a day that is stuck, leaves the others going. So does a sources factory that
fails at the start: its feed is served from its state, and each run calls the factory again (so connect in
the factory, not when the module is imported). After a call that failed the module's `close` runs, and the
factory is called again only once that has ended: it could close what the next call opens. Until then each
run of the feed fails, so a `close` that never ends, like a factory that does not answer, needs a restart;
give both a time limit. They do share a process: a source that ends it, runs out of memory or never yields
stops them all. And the start is refused, with an error that names each feed, when a file, a key or the
state of any feed does not hold: a feed that was left out would be gone from discovery for its readers.

**Add a feed to a service that runs.** Write the file, with the feed you have as one entry, remove
the three variables above, and leave `CADF_STATE_DIR` as it is. `cadf check --feeds` checks the file, but
it reads no key list (`retired_keys`) and no state directory, and does not compare the keys of the feeds;
the start does, before it publishes anything.
At the next start the first feed's state stays in `CADF_STATE_DIR` itself, and the new feed's goes to
`feeds/<feed_id>` in it. If the service was last run by version 0.14 or earlier, set `state_dir` of
its feed to `"."`. To bring in a feed that another service published, stop that service and give the
feed its directory as `state_dir`; items keep naming the base URL they were published with, so keep
that one answering. To go back to one feed, start it with `CADF_STATE_DIR` set to that feed's own
directory.

**What a start refuses.** A start that would leave a feed's state behind is refused, and one where two
feeds have one directory. A directory may be inside another, as `feeds/<feed_id>` is, but not inside what
a feed keeps there ([its `store/`, `requests/` and so on](#backup-and-recovery)), nor in the place of a
file that the service reads in `CADF_STATE_DIR`. That holds for the feeds of this start, those that it
leaves out, and `CADF_STATE_DIR` itself, and for a service of one feed too. Symbolic links are followed to
find it out. Two feeds may have links to one `archive/` or `methodologies/`, but not to one
`store/`, `requests/`, `keys/` or state file, nor to a place inside what the other feed keeps, such as a `store/`
or another `archive/` inside the other's `archive/`. Two names that differ only in case, in their Unicode form, or in dots and
spaces at the end count as one directory while neither is there: make them first if your volume tells them apart. A start with
demo feeds only looks at no directory. The service knows whose a directory is from `service.json` in it
and from `service-feeds.json` in `CADF_STATE_DIR`, so keep both: under another `CADF_STATE_DIR`, a
directory without its `service.json` can go unnoticed, and so can a feed that the start leaves out,
wherever it is.

**When a feed's state is not there.** A feed that `service-feeds.json` names has been started, so a start is
refused when its directory shows neither its `service.json` nor a store, also when you give it another
empty directory. Mount its volume, or [restore it](operating.md#restoring-the-store). You can leave the
feed out until then, but not give its directory to another feed. The start reads `service-feeds.json` in
`CADF_STATE_DIR` and in the directory of each feed that it starts, which has one if it was a
`CADF_STATE_DIR` before. Only you can say that the state is gone for good: stop the service and remove the
feed's entry from the file that the error names, in `feeds` or `left_out`.
The start cannot tell when the volume of `CADF_STATE_DIR` itself is not mounted, or one that holds only a
feed's `store/`. The feed is then served empty, and nothing is published while the ledger has its
declarations (`store_behind_ledger`).

**Operate one of them.** `cadf correct`, `freeze`, `unfreeze` and `requests` take `--feed <feed_id>`,
which is required when there are several. They find its directory from `service-feeds.json`, which the
service writes in `CADF_STATE_DIR` (its `left_out` lists the feeds of earlier starts that the last one
did not publish). Log lines have a `feedId`, and `/status` a list:
`{ "feeds": [{ "feed_id": "coffee", ... }, { "feed_id": "tea", ... }] }`, each member as in
[Monitoring](#monitoring). Back up `CADF_STATE_DIR` whole, and each `state_dir` outside it.

A host starts the same with `startFeeds` ([Extend the service](#extend-the-service)). One with its own
store and scheduler runs one `runJob` per feed and serves them from a `FeedHost`
([Operating, "Routes"](operating.md#routes)).

## Release cadences

A methodology in CADF 0.3 releases a series `daily` or at `quarter_start`; there is no weekly,
monthly or business-day schedule. The feed still has a snapshot every day: between releases an item
repeats the last released value and says which day it is of
([Operating, "How the feed works"](operating.md#how-the-feed-works)).

- **Data that comes late.** A source that throws `SourceNotReadyError` says "try again later": the
  day waits, and so does every day after it. It never means "there is no value today". A source that
  throws it on weekends stops the feed on the first one.
- **Do not repeat a value yourself.** A source that returns Friday's valuation on Sunday makes an
  item whose `value_as_of` is Sunday, which is not true.
- **Monthly.** A host that calls `runJob` itself can freeze a `daily` series on every day but a
  month's last ([`examples/monthly.ts`](../examples/monthly.ts)):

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

  Spread its result into the job's dependencies (`runJob({ ...monthly(methodology, series), context,
  alerts }, now)`). The held days then repeat the month-end number with its own `value_as_of`, and a
  flow's next period covers the whole month. Two methodology versions are published, and
  `next_release_not_before` is null while a series is held, so tell readers the cadence in the
  entry's `description`. Correct month-end dates only. `cadf serve` cannot do this.

## Corrections and freezes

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

- **`cadf correct`** asks for a correction of one date. Put the source right first: the service
  computes the named series again, under the same release rule, and publishes them as a new revision
  ([Operating, "Corrections"](operating.md#corrections)). Nobody types a value. A request is refused
  when the date was never published, has no item of the series, or has another request open.
- **`cadf freeze`** holds a series, or every series with a `--tag`, at its last released value, from
  the next day decided on. A frozen series is not asked of its source, so a freeze also gets a feed
  going whose day is stuck on a broken source. The freeze is public: items under it name a
  methodology version that states it ([Operating, "Freezes"](operating.md#freezes)).
- **`cadf unfreeze`** lifts it. A day that ended while the freeze was in force stays held.
- **`cadf requests`** shows what waits, what was refused and why, every correction with its revision,
  and the freezes in force; `--json` adds every freeze change ever made. Its output is restricted.

A request file the service may not read, such as another user's with a strict umask, holds back
nothing else. The service logs `cadf operator request could not be read` with its id at every sweep,
and takes it up, after the later ones, once it can read it: correct its owner or its mode, or delete it.

The reason and the author are required and kept, and never published or logged. To withdraw a
request the service has not taken up yet, delete its file, `<state-dir>/requests/<id>.json`.

## Rotate the signing key

Readers verify an old item with the key that signed it, so the feed must serve that key for as long
as it serves the item. The service refuses to start when published items, or signed ones that the next run
publishes, were signed with a key it would no longer list. To change the key, also from Ed25519 to ML-DSA-65:

1. Wait until nothing is unfinished: `/status` shows `days_behind` 0 and the last run `ok`. A
   snapshot that is anchored and not yet signed needs the old key, and the service refuses a new one
   until it is published.
2. Stop the service, set the new `CADF_SIGNING_SEED` (and `CADF_SIGNING_ALG`), and start it. It
   refuses, and prints the entry for the old key, ready to paste. If it says that the state directory
   does not hold that public key (a key changed under 0.14), start once with the old seed: the
   service saves the key, also when it refuses that start. Then start with the new seed again, and
   the entry is complete.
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

`startService` takes any `Signer`, so the private key can stay in a key service.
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

## Backup and recovery

Everything the service must not lose is in `CADF_STATE_DIR`:

| Path | What |
| --- | --- |
| `store/` | One file per snapshot and an index: salts, true values, the log. The only copy |
| `archive/` | Each published object, never overwritten. The feed is served from it: a reader that meets a missing object holds back that day and the later ones it reads with it |
| `corrections.json`, `freezes.json`, `requests/` | What operators asked for, and what became of it |
| `methodologies/`, `keys/` | Every methodology text and public key the service was started with |
| `service.json` | What the running service was started with, for the operator commands |
| `service-feeds.json`, `feeds/` | Only with [several feeds](#several-feeds-in-one-service): where each feed is, and the feeds' own directories, each with all of the above |

It is **restricted**: the store holds true values. It holds no private key. Let only the service's user
read the directory (`chmod 700`): each write makes new files, with the permissions the process gives
(`umask`), so a file you restrict by itself does not stay so.

- **Writes.** A file is written beside its place, synced and renamed, and the index comes last, so
  a crash or a power cut at any point leaves a state the next start continues from. A `.tmp` file
  left behind is not used and may be deleted while the service is stopped.
- **Back up** after each run, with the service stopped, or as an atomic snapshot of the volume. A
  file-by-file copy taken while the service writes can be of two moments.
- **An older copy cannot continue a feed.** The day it misses would be made again with other salts.
  The service sees that the ledger is ahead and stops with `store_behind_ledger`
  ([Restoring the store](operating.md#restoring-the-store)).
- **One process per state directory.** Before each write the store checks that the files are as it
  left them; otherwise the write fails with `StoreChangedError`, and the store reads the files again.
  There is no lock, and a change made between that check and the write is not seen. So stop the old
  instance before you start the new one (in Kubernetes, the `Recreate` strategy, and one replica).
- **Keep the clock synchronized** (NTP). An item released after its declaration's record time fails
  validation for good ([Clocks](operating.md#clocks)).

Version 0.14 and earlier kept the store in one file, `store.json`. The first write moves it into
`store/`, once, and leaves the old file as it was. It is not read or updated again: do not go back to
an older version with it.

After a change of the key, the methodology or the state, run `cadf validate --since start`.

## Monitoring

- `GET /healthz` answers 200 while the process is up, whatever became of the last run. Use it as the
  liveness probe; the Docker image does.
- `GET /status` says whether the feed keeps up. It is on the service's own origin, not under the
  path of `CADF_BASE_URL`, and holds no error text, value or waiting reason:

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
  "newest_published": "2027-01-05",
  "days_behind": 0
}
```

  `result` is `ok`, `waiting` (a day's inputs are not ready), `failed` or `stopped`. `days_behind`
  counts the whole days through yesterday that are not done. Alert when it stays above 0 for longer
  than your data normally takes, and when `finished_at` is older than a few sweeps. With several feeds,
  a feed whose storage fails or takes longer than two seconds repeats its last `newest_published`
  (null when it knew none), and the log has a warning with its `feedId`.
- **The log** is JSON lines: `cadf snapshot` for each snapshot, an error line that names a failure
  by its [code](operating.md#error-codes), step, source and series, and `cadf sweep still running`
  every ten minutes of a long run. It never holds error messages, which can quote source data. To
  see them, as `errorMessage`, set `CADF_LOG_ERROR_DETAIL=1` where the log is as protected as the data.
  A line that cannot be written (a full disk) is lost, stderr says so, and the service goes on and logs
  again when it can.

## Docker

`ghcr.io/fairmint/cadf` is the service as an image, for `linux/amd64` and `linux/arm64`. Each npm release
from 0.18.0 on has the tag of its version, and `latest` is the newest: name a version in production.
It runs `cadf serve`; the [`Dockerfile`](../Dockerfile) builds the same image (`docker build -t cadf .`).
To see it work, serve the example feed with no ledger, as in the [quickstart](#quickstart):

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
  -e CADF_SOURCES=feed/sources.mjs --env-file .env ghcr.io/fairmint/cadf:0.18.0
docker exec cadf cadf requests
```

On SIGTERM the service asks the run in progress to end, waits up to 8 seconds for it and for the
sources module's `close`, and exits; the next start goes on from the last saved step. `docker stop` waits 10 seconds by default.
During its start the service exits at once.

`docker buildx imagetools inspect ghcr.io/fairmint/cadf:0.18.0 --format '{{ json .Provenance }}'` shows which
commit an image was built from, and how.

## Configuration

| Variable | Meaning |
| --- | --- |
| `CADF_METHODOLOGY` | Path of the methodology JSON file (required). To change it, give the file a new `name`: a name already published with other content is refused ([Methodology changes](operating.md#methodology-changes)) |
| `CADF_SOURCES` | Path of the sources module (required). It exports `sources` (or a default export): an object of sources, or a function of the environment, async or not, that returns one. An optional `close` export is called when the service stops, after the run ended or was given up, and when the start fails, also in the function itself; if it fails, that is only logged. With [several feeds](#several-feeds-in-one-service) it is also called after each call of the function that failed, and the function is not called again before that `close` has ended, so it must end, and the function must open anew what it ends: `pool = new Pool()`, not `pool ??= new Pool()`. It is not called when the function has not ended by the time the service gives up waiting |
| `CADF_PROFILES` | Files of the profiles the package does not ship, comma-separated. The methodology is checked against them at start ([Your own asset class](#publish-your-own-asset-class)) |
| `CADF_BASE_URL` | The feed's public root, which items name (required). A path is allowed (`https://example.com/cadf`) |
| `CADF_FEED_START` | First snapshot date, a calendar date as `YYYY-MM-DD` (required) |
| `CADF_NETWORK` | `devnet` (default), `testnet`, `mainnet` or `localnet` |
| `CADF_MODE` | The publication mode, `root` or `full` ([SPEC 5.6](../spec/SPEC.md#56-modes)). Unset, this service publishes in `root` mode; the standard names no default |
| `CADF_LEDGER_JSON_API_URL` | Ledger JSON API v2 of the participant. Absent: demo |
| `CADF_PUBLISHER_PARTY` | The publisher party, sole signatory of each declaration (required with a ledger) |
| `CADF_LEDGER_TOKEN`, or `CADF_LEDGER_OAUTH_TOKEN_URL` with `_CLIENT_ID` and `_CLIENT_SECRET` (optional `_AUDIENCE`, `_SCOPE`) | The credentials, as for [`cadf validate --ledger`](cli.md#on-canton); neither for an open local ledger, which needs `CADF_LEDGER_USER_ID` instead (any name) |
| `CADF_SIGNING_ALG` | `ed25519` (default) or `ml-dsa-65` ([SPEC 7](../spec/SPEC.md#7-signatures) recommends it for a new feed). On a live feed, changing it is [a key rotation](#rotate-the-signing-key) |
| `CADF_SIGNING_SEED` | Seed of the signing key, 64 hex characters (required with a ledger). On a live feed, changing it is [a key rotation](#rotate-the-signing-key) |
| `CADF_RETIRED_KEYS` | File with a JSON array of the keys that signed earlier items ([Rotate the signing key](#rotate-the-signing-key)) |
| `CADF_OBSERVERS` | Observer parties of each declaration, comma-separated; no party twice, never the publisher |
| `CADF_DISPLAY_NAME`, `CADF_FEED_TITLE` | Names shown in discovery and the Atom feed |
| `CADF_STATE_DIR` | Where the service keeps everything it must not lose (default `./cadf-state`; [Backup and recovery](#backup-and-recovery)) |
| `CADF_HOST`, `CADF_PORT` | Listen address (default `0.0.0.0:8080`) |
| `CADF_SWEEP_MINUTES` | Minutes between job runs (default 60, at most 35791: about 24.8 days) |
| `CADF_SOURCE_TIMEOUT_SECONDS` | How long one answer of a source may take before the day fails and is tried again at the next sweep (default 300; 0 for no limit) |
| `CADF_SETTLE_SECONDS` | How long after publishing a snapshot reaches feed pages (default 120; [`ServingConfig.settleSeconds`](operating.md#routes)) |
| `CADF_CORS` | `1` to let browsers on any origin read the feed |
| `CADF_FEEDS` | A JSON file of several feeds, in place of `CADF_METHODOLOGY` and `CADF_SOURCES` ([Several feeds in one service](#several-feeds-in-one-service)) |
| `CADF_LOG_ERROR_DETAIL` | `1` to log error messages, their causes and waiting reasons. Restricted: a message can quote source data, so set it only where the log is as protected as that data |

The service reads the whole configuration at start and lists every problem at once. It logs when
the first day will be published if `CADF_FEED_START` is not over yet, and how long after publishing a
snapshot reaches feed pages.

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
  and `archiveContract` ([Operating, "The job"](operating.md#the-job)), and pass both as `storage`.
  Runs of one feed must still not overlap.
- `FileStore`, `FileArchive`, `FileFreezeStore` and `FileCorrectionQueue` are exported for a host
  that keeps its state in files; `jsonApiLedger` is in `@fairmint/cadf/canton`.
- A publisher with its own process model or scheduler uses `runJob` and `createFeedHandler`
  directly ([Publish from your own code](library.md)).

**A small active set.** Before every write the anchor lists the publisher party's active
declarations through `/v2/state/active-contracts`, the plain HTTP endpoint, which refuses an answer
longer than the participant's `http-list-max-elements-limit` (200 by default, HTTP 413). A feed
keeps one active declaration, so the limit counts the party's feeds, not its days; past it anchoring
fails, never silently. A publisher beyond it gives `CantonDeclarationLedger` a `DeclarationLedgerApi`
that reads the streaming endpoint.
