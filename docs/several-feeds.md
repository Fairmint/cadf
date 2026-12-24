# Several feeds in one service

[Docs](README.md) › [Run a publisher](publishing.md) › Several feeds

One `cadf serve` can publish several feeds of one publisher: one base URL, one discovery document that lists them all, one
process. `CADF_FEEDS` names a JSON file with what is each feed's own; the other
[variables](deploying.md#configuration) hold for all of them.

## Try it

With the package installed as in the [quickstart](publishing.md#quickstart), this publishes coffee from three days ago and
tea from yesterday:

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

## The feeds file

Each member of `feeds` is a feed id, as its methodology has it. A member of a feed is the name of a
[variable](deploying.md#configuration) in lower case without `CADF_`, and means the same:

| Member | Meaning |
| --- | --- |
| `methodology`, `sources` | Required. Two feeds may name one sources module, also through a symbolic link; it is loaded once, and they share what its factory returns |
| `feed_start` | Required, here or in `CADF_FEED_START` |
| `profiles` | A list of files |
| `every`, `update_policy`, `max_interval`, `access`, `feed_title`, `mode`, `signing_alg`, `retired_keys`, `sweep_minutes`, `settle_seconds`, `source_timeout_seconds` | As the variables |
| `replaces` | The feed this one continues, as in `CADF_REPLACES`, but an object and not text |
| `signing_seed_env` | The **name** of the variable that holds this feed's seed, for a key of its own. A seed is never written in the file |
| `state_dir` | Where this feed keeps its state, taken from `CADF_STATE_DIR`. Default `feeds/<feed_id>` |

What a feed leaves out comes from the variable, so one `CADF_SIGNING_SEED` can sign for every feed,
each under a key id of its own. `CADF_METHODOLOGY`, `CADF_SOURCES`, `CADF_FEED_TITLE` and
`CADF_REPLACES` are refused.
The base URL, the ledger, the publisher party, the network and the observers are the publisher's, so
they are the same for every feed. The other paths in the file are relative to the file.

Two feeds need methodology names of their own, because `/methodology/<name>` serves one document. So the
start is also refused for a name that another feed has decided a snapshot or a correction under, published or
not, or that an operator freeze can give it (`<name>.freeze-` and 12 hex digits, with a longer `<name>` cut
to 108 characters). Discovery serves one entry for each key. So several feeds can list one key in
`retired_keys` with the same entry, but a key that a feed signs with and does not list itself can be in no
other feed: its `valid_from` changes when the feed first publishes.

## What feeds share

**One feed does not stop another.** Each has its own state directory, job and schedule. A source that fails, waits or
hangs, or a snapshot that is stuck, leaves the others going. They do share a process: a source that ends it, runs out of memory
or never yields stops them all.

<details>
<summary>When a sources factory fails at the start</summary>

Its feed is served from its state, and each run calls the factory again, so connect in the factory, not when the module
is imported. After a call that failed the module's `close` runs, and the factory is called again only once that has ended:
it could close what the next call opens. Until then each run of the feed fails, so a `close` that never ends, like a factory
that does not answer, needs a restart; give both a time limit.

The start is refused, with an error that names each feed, when a file, a key or the state of any feed does not hold: a
feed that was left out would be gone from discovery for its readers.

</details>

## Add a feed to a running service

Write the file, with the feed you have as one entry, remove `CADF_METHODOLOGY`, `CADF_SOURCES`, `CADF_FEED_TITLE`
and `CADF_REPLACES`, and leave `CADF_STATE_DIR` as it is. `cadf check --feeds` checks the file, but
it reads no key list (`retired_keys`) and no state directory, and does not compare the keys of the feeds;
the start does, before it publishes anything.
At the next start the first feed's state stays in `CADF_STATE_DIR` itself, and the new feed's goes to
`feeds/<feed_id>` in it. To bring in a feed that another service published, stop that service and give the
feed its directory as `state_dir`; items keep naming the base URL they were published with, so keep
that one answering. To go back to one feed, start it with `CADF_STATE_DIR` set to that feed's own
directory.

## Operate one of them

`cadf correct`, `freeze`, `unfreeze` and `requests` take `--feed <feed_id>`,
which is required when there are several. They find its directory from `service-feeds.json`, which the
service writes in `CADF_STATE_DIR` (its `left_out` lists the feeds of earlier starts that the last one
did not publish). Log lines have a `feedId`, and `/status` a list:
`{ "feeds": [{ "feed_id": "coffee", ... }, { "feed_id": "tea", ... }] }`, each member as in
[Monitoring](deploying.md#monitoring). Back up `CADF_STATE_DIR` whole, and each `state_dir` outside it.

A host of its own starts the same with `startFeeds` ([Extend the service](library.md#extend-the-service)). One with its own
store and scheduler runs one `runJob` per feed and serves them from a `FeedHost` ([Routes](library.md#routes)).

## State directories

The start refuses a layout that could lose or mix the feeds' state. Open the case you meet:

<details>
<summary>What a start refuses</summary>

A start that would leave a feed's state behind is refused, and one where two
feeds have one directory. A directory may be inside another, as `feeds/<feed_id>` is, but not inside what
a feed keeps there ([its `store/`, `requests/` and so on](deploying.md#backup-and-recovery)), nor in the place of a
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

</details>

<details>
<summary>When a feed's state is not there</summary>

A feed that `service-feeds.json` names has been started, so a start is
refused when its directory shows neither its `service.json` nor a store, also when you give it another
empty directory. Mount its volume, or [restore it](troubleshooting.md#restoring-the-store). You can leave the
feed out until then, but not give its directory to another feed. The start reads `service-feeds.json` in
`CADF_STATE_DIR` and in the directory of each feed that it starts, which has one if it was a
`CADF_STATE_DIR` before. Only you can say that the state is gone for good: stop the service and remove the
feed's entry from the file that the error names, in `feeds` or `left_out`.
The start cannot tell when the volume of `CADF_STATE_DIR` itself is not mounted, or one that holds only a
feed's `store/`. The feed is then served empty, and nothing is published while the ledger has its
declarations (`store_behind_ledger`).

</details>
