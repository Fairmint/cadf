# The `cadf` command

[Docs](README.md) › The `cadf` command

`cadf` checks a feed, exports its verified items, and runs a publisher. It comes with the npm
package and needs Node.js 22 or later:

```sh
npx @fairmint/cadf validate https://feed.example.com     # without installing it
npm install @fairmint/cadf && npx cadf --version         # in a project; use this in a script
```

| Command | Does |
| --- | --- |
| [`cadf validate`](#cadf-validate) | Checks a served feed against the specification |
| [`cadf export`](#cadf-export) | Writes a feed's verified items as JSONL, CSV or a table |
| [`cadf check`](#cadf-check) | Checks a methodology, its sources and its profile before anything is published under it |
| [`cadf serve`](#cadf-serve) | Runs the reference publisher service |
| [`cadf party`](#cadf-party) | Makes the key and the Canton party of a publisher that holds its own key |
| [`cadf correct`, `cadf freeze`, `cadf unfreeze`, `cadf requests`](#operating-a-running-service) | Asks a running service for a correction or a freeze, and shows what became of it |

`cadf --help` lists the commands of the installed version, `cadf help <command>` (or
`cadf <command> --help`) prints one command's options, and `cadf --version` (`-V`) its version. A mistake
prints one message and exits 2.

## cadf validate

```text
cadf validate <base-url> [options]
cadf validate --cns <name> --scan-url <url> [options]
```

Checks a live feed against the specification: discovery, the newest page and a walk from it, the
Atom feed, the archives, the history log, the methodology, every item's signature and inclusion
proof, and the profile rules. `<base-url>` is where the discovery document is served
(`<base-url>/.well-known/canton-asset-feed.json`), with its `https://`.

The report says, for each snapshot, whether it is anchored on Canton: anchored, not anchored, or
couldn't check (the `snapshots` member of `--json`; every snapshot is "couldn't check" without
`--ledger`). A snapshot confirmed through the active declaration's history log counts as anchored.
[`spec/VERIFY.md`](../spec/VERIFY.md) states every check, so that you can do it without this tool.

A plain run reads the newest page and the archives of its snapshots, which is a sample: the result line
says how many of the feed's snapshots it covered. `--since start` reads them all.

| Option | Effect |
| --- | --- |
| `--since <cursor>` | Also walk the feed from this cursor to the end; `--since start` walks the whole history (SPEC 9.2) |
| `--as-of <instant>` | Also check the archive of this `as_of` (repeatable); a date alone means its midnight UTC |
| `--feed <feed_id>` | Only this feed of the discovery document |
| `--min-items <n>` | Fail when fewer than `n` items of a feed were checked. A feed that has published nothing yet passes otherwise, so use it on a feed that should have items |
| `--state <file>` | The log heads recorded on earlier runs ([The state file](#the-state-file-of-validate)) |
| `--profile <file>` | An extra `profile.json` (repeatable) |
| `--party <party-id>` | Fail unless discovery names this publisher party. Take the party id from the publisher, not from its host |
| `--network <name>` | Fail unless discovery names this network (`mainnet`, `devnet`, ...) |
| `--cns <name>` | Start from this CNS name instead of a base URL: discovery must name the entry's owner as the publisher (SPEC 9.1) |
| `--scan-url <url>` | With `--cns`: the Scan API to read the entry from. Use one you trust, over `https` |
| `--ledger` | Also check on Canton through the Ledger JSON API v2, reading as the publisher or an observer (VERIFY route A): the head is active with the log's root and size, the reading party sees no other active declaration of the feed (an observer sees only those that name it), and each declaration's entry, the head's included, is in the head's log with its `as_of` and revision |
| `--disclosure` | With `--ledger`: check as any party instead ([Checking by disclosure](#checking-by-disclosure)) |
| `--timeout <seconds>` | End the whole run after this long. It then has no result: nothing is printed on stdout, nothing is recorded, and the exit code is 1 |
| `--max-pages <n>` | Feed pages per walk (default 1000) |
| `--max-log-pages <n>` | Log pages per feed (default 1000, 10 million snapshots); a longer log fails |
| `--json` | Print the report as JSON |
| `--verbose` | List passed checks too |

`--party` and `--network` prove who publishes only together with `--ledger`: a host can copy the
names and serve its own keys.

| Exit code | Meaning |
| --- | --- |
| 0 | Every check passed |
| 1 | A check failed, or the run ended at `--timeout` |
| 2 | A usage error (an option, an argument, a file or a variable), or `--state` could not be written; the report is printed first |

A failure is not always a fault of the feed. When a request got no answer, or 429, 502, 503 or 504,
after three tries, the JSON report has `"reachable": false` and the result line ends with "this may
be an outage, not an invalid feed". Alert the people who run the host then, and the publisher
otherwise.

### A restricted feed

`CADF_FEED_TOKEN` is the bearer token for a feed that is not public, for `cadf validate` and `cadf export`. It is sent to the
origin of `<base-url>` alone, so it is refused with `--cns`.

### The state file of validate

`--state` names a JSON file of the log heads (size and root) seen on earlier runs, and of the signing keys that
items were accepted under. Each feed's log must
extend every head, or the publisher rebuilt its history. Use the same file on every scheduled run: a
head that was never recorded protects nothing.

- The file is created when missing. When it is a link, the file it names is written.
- A feed's new head takes the place of its earlier ones, which its log extends, once the log itself verified
  (VERIFY "Check the log"): its entries, its head on the ledger and the fork check (with `--ledger`). An
  archive, a page or an item that fails does not hold the head back: the run fails, and the head is remembered.
- When discovery lists a feed or a key id twice (a consumer's `discover` refuses it), or names another
  publisher than `--party`, `--network` or `--cns` ask for, no feed of that document records a head. A
  feed listed twice is checked as first listed.
- A feed with recorded heads that discovery no longer lists fails, and its heads are kept.
- A key is recorded with the head of its feed, once an item it signed passed every check. When discovery
  lists another key under a recorded id, the run fails (`keys`) and no feed of that document records a
  head: a rotation uses a new key id. A key that discovery no longer lists is not a failure by itself.
- The file is replaced through a temporary file beside it and a rename, so a failed write (exit 2) keeps the
  saved heads.

### On Canton

`--ledger` reads its configuration from the environment, for `cadf validate` and `cadf export`:

| Variable | Meaning |
| --- | --- |
| `CADF_LEDGER_JSON_API_URL` | Ledger JSON API v2 base URL (required) |
| `CADF_LEDGER_TOKEN` | A bearer token; or, instead: |
| `CADF_LEDGER_OAUTH_TOKEN_URL` | OAuth 2.0 token endpoint for the client-credentials grant |
| `CADF_LEDGER_OAUTH_CLIENT_ID`, `CADF_LEDGER_OAUTH_CLIENT_SECRET` | Required with the token URL |
| `CADF_LEDGER_OAUTH_AUDIENCE`, `CADF_LEDGER_OAUTH_SCOPE` | Optional token request parameters |
| `CADF_LEDGER_READ_AS` | Parties to read as, comma-separated, or `*` for any party; default the publisher party from discovery |
| `CADF_LEDGER_ACT_AS` | With `--disclosure` (required): the checking party, any party the token can act as |
| `CADF_LEDGER_USER_ID` | With `--disclosure`, and for `cadf serve`: the participant user to submit as, when no token names one. An open local ledger refuses a command without it, and takes any name |

### Checking by disclosure

With `--disclosure` any party can check, by exercising `CadfDeclaration_Check` with the served blob as
a disclosed contract (VERIFY route B). It makes one transaction per head, and no fork check.

- Any party on a participant connected to the declarations' synchronizer can check, provided that
  participant and the publisher's both vet cadf-declaration 0.6.0, the package the check runs.
- Each check is a transaction, and the publisher's participant sees which party checked.
- The publisher's participant confirms the check, so the check needs it online, and shows that it vouches for the
  head now, not when the head was created or that it is the only one.
- If the publisher's participant has not vetted 0.6.0, Canton refuses the check and the head is
  reported as not checked.
- A disclosure check confirms only an active declaration: the publisher's participant refuses one of a
  declaration that was advanced. The active one is the head, served in the log document; the head's log covers
  every earlier snapshot.
- The declaration's package is confirmed only when the feed serves `template_id`. A publisher turns that
  on with two settings: `PublisherConfig.serveDisclosureReference` writes the members into the
  archived object, and `ServingConfig.serveDisclosureReference` serves them. Set both: readers get only
  what the serving setting serves.

### On a schedule

A publisher can check its own feed, and a consumer the feeds it depends on, from a scheduled job.
In GitHub Actions, with the recorded heads kept in the cache and the report as an artifact:

```yaml
on:
  schedule:
    - cron: '20 6 * * *'
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v7
        with:
          node-version: '24'
      - uses: actions/cache/restore@v4
        with:
          path: cadf-heads.json
          key: cadf-heads-${{ github.run_id }}
          restore-keys: cadf-heads-
      - run: >
          npx --yes @fairmint/cadf@0.22 validate "$FEED_URL"
          --since start --min-items 1 --timeout 1200 --state cadf-heads.json --json > cadf-report.json
        env:
          FEED_URL: https://feed.example.com
      - uses: actions/cache/save@v4
        if: ${{ !cancelled() && hashFiles('cadf-heads.json') != '' }}
        with:
          path: cadf-heads.json
          key: cadf-heads-${{ github.run_id }}-${{ github.run_attempt }}
      - uses: actions/upload-artifact@v4
        if: ${{ !cancelled() }}
        with:
          name: cadf-report
          path: cadf-report.json
```

The heads are saved when the check fails too: only heads that verified are in the file. A cache can be
evicted, and then the job starts from no recorded head; keep the file somewhere durable when a rebuilt
history matters to you. The version is pinned to 0.22 because a minor version may change the checks.

## cadf export

```text
cadf export <base-url> [options]
cadf export --cns <name> --scan-url <url> [options]
```

Reads a feed, verifies every item as [the library does](consuming.md), and writes the verified ones as
rows. It is the way to read a feed from Python, SQL or a shell; loading the rows into a warehouse is in
[`data-platform-mapping.md`](data-platform-mapping.md).

```sh
# A first look: the newest value of each metric
npx @fairmint/cadf export https://feed.example.com --latest --format table

# A scheduled job: a CSV file of every verified item, and what was read so far
npx @fairmint/cadf export https://feed.example.com --state cadf-state.json --out cadf-items.csv

# Only the rows since the last run, into a program of yours
npx @fairmint/cadf export https://feed.example.com --state cadf-stream.json | python3 load.py
```

Rows go to stdout or to `--out`. Everything about the run goes to stderr: what was held back and why, and a last
line with the number of rows.

| Option | Effect |
| --- | --- |
| `--feed <feed_id>` | The feed to read. Required when the publisher serves several |
| `--latest` | Only the newest value of each series: for a flow, its newest period |
| `--format <format>` | `jsonl` (the default): the item's canonical JSON on one line. `csv`: the flat columns of [the mapping](data-platform-mapping.md#cadf_item-one-row-per-item-key-item_id), with a header. `table`: aligned text to read, with a few columns; do not parse it |
| `--out <file>` | Keep a file that holds every verified item. The format is `csv` when the name ends in `.csv` and `--format` is not given. With `--latest` the file is replaced on each run |
| `--state <file>` | What was read so far, so that the next run goes on from there. Created when missing |
| `--retired <file>` | With `--state`: the ids of the items no longer in effect, as a CSV with the column `item_id`, replaced on each run ([Corrections](#corrections-and-withdrawals)) |
| `--keep-days <n>` | With `--state`: keep the newest n days of values in the state, and only an id and a hash of older items ([The size of the state file](#the-size-of-the-state-file)) |
| `--party <party-id>` | Refuse a feed whose discovery names another publisher party |
| `--network <name>` | Refuse a feed on another network |
| `--cns <name>` | Start from this CNS name instead of a base URL: discovery must name the entry's owner as the publisher |
| `--scan-url <url>` | With `--cns`: the Scan API to read the entry from |
| `--ledger` | Also confirm the feed's head on Canton. The variables are [those of `cadf validate`](#on-canton) |
| `--disclosure` | With `--ledger`: check as any party ([Checking by disclosure](#checking-by-disclosure)) |
| `--profile <file>` | An extra `profile.json` (repeatable) |
| `--timeout <seconds>` | End the run after this long. Rows written before stay, and so does the state saved with them |
| `--max-pages <n>` | Feed pages read before rows are written and the state is saved (default 1000). A run goes on until the feed's end either way; a small number loses less when a run is stopped |
| `--max-log-pages <n>` | Log pages read (default 1000) |

| Exit code | Meaning |
| --- | --- |
| 0 | Every item read is verified and written |
| 1 | The rows written are verified, but the feed holds more: items are held back until a later run, this run refused an item, the publisher signed two items under one id or values that contradict each other, the pages are behind the feed's log, or (with `--ledger`) the host is behind Canton. stderr says which |
| 2 | A usage error, or a file or stdout could not be written |
| 3 | The feed could not be read: no answer, not a CADF feed, `--timeout`, or another publisher than the one asked for. Rows written before it stay; run again |
| 141 | The program reading stdout closed it (`cadf export ... \| head`). The state is not saved for rows it may not have read |

A job should load the rows on 0 and on 1, and alert on everything but 0. One 1 after an outage is usual, and
clears on the next run. So does one in the minutes after a publication, before the pages serve it.

### What is written, and what can repeat

Only **effective** items are written: verified, not in conflict, and not replaced by a correction already
read. An item that is not verified never appears, whatever the exit code.

- **With `--out`** the file holds every effective item once, plus the rows written before they were
  corrected. Each run offers the file everything the state holds, and skips each `item_id` already
  there. So nothing repeats, and a file that was deleted, cut short by a crash, or
  restored from a backup is complete again after the next run. `--state` makes the run faster, and it
  carries what a reader must remember: the recorded log head, and the items a later one can conflict with.
- **On stdout** without `--state`, a run prints the whole feed. With `--state` it prints the rows since the last
  run. The rows are handed over first and the state is saved after them, so a run stopped in
  between prints the same rows again: **rows can repeat, and none is skipped**. Drop repeats on `item_id`.
  Rows redirected to a file (`>> rows.jsonl`) are on the disk before the state is saved.
- Behind a pipe, `cadf` knows that the other program took the bytes, not that it finished its work or that
  its output is on the disk. If it can fail after reading, copy the state file before the run and put the
  copy back when it failed, or use `--out`, which needs no such care.
- With `--latest` or `--format table` the output is the whole answer each time, printed once the
  feed was read to its end.

One state file belongs to one kind of output. A run that prints new rows refuses the state of a run with
`--out`, `--latest` or a table, and the reverse: it would never print the rows the other one
read. A state saved by the library (`JSON.stringify(feed.toJSON())`) is accepted, and the library accepts
one of `cadf export`. The state of `cadf validate` is another file.

Do not run two exports on the same files at once; in cron, wrap the command in `flock`.

`--out`, `--state` and `--retired` follow links: the file a link names is written, and the link stays. Each
needs a regular file of its own, and none can be a `--profile` file.

### Corrections and withdrawals

Rows are only appended, so the output is a log:

- **A correction** is a new row with the same metric and `as_of`, a higher `revision`, and `replaces`
  naming the row it corrects. The corrected row stays in a file. Read the row with the highest `revision`
  ([a view that does](data-platform-mapping.md#cadf_effective-the-rows-in-effect)). A run that reads an item and its
  correction together writes only the correction, so `replaces` can name an id that is in no row.
- **A withdrawal** is a correction whose `value` is empty in the CSV, and that has `withdrawn` in the JSONL: the publisher
  takes the value back and gives none. Later snapshots that repeat the value are taken back too. stderr lists it under
  `withdrawn`, and the exit code stays 0.
- **A contradicted item**: the publisher signed two different items under one id, or under
  the id of its correction, and the value is unknown. The run that finds it lists the id on stderr
  under `contradicted` and exits 1. This should never happen; tell the publisher.

`--retired <file>` holds the ids of the corrected, withdrawn and contradicted rows, so that a loader needs no rule of its own: the
rows that have a value, and whose `item_id` is not in it, are the values in effect. It is written after the rows and before the state. Only
a reader that kept its items can tell that an item changed, so it needs `--state`.

### The size of the state file

The state holds every item read, and is read and written whole on each run. For a feed of 20 items a day that
is 14 MB after one year and 71 MB after five (46 and 229 MB when it is signed with ML-DSA-65).
`--keep-days 90` keeps the values of the newest 90 days, the two newest older releases of each series and the first item, and an
id and a hash of every other item: about 9 MB after five years (17 MB with ML-DSA-65).

What the run prints and its exit code stay the same. `--retired` leaves out an old row that repeats a value withdrawn later, so read
the rows through the [views](data-platform-mapping.md#cadf_effective-the-rows-in-effect):
[what a smaller state still detects](consuming-advanced.md#making-the-state-smaller). The old values are gone from
the state, so it is only for new rows on stdout and for `--latest`. A run with `--out` or `--format table`, which
writes every item, refuses the option, and a state it was used on.

## cadf check

```text
cadf check <methodology.json> [options]
cadf check --feeds <file> [--feed <feed_id>] [options]
```

Checks a methodology file as `cadf serve` does at its start, without starting it: the schema, the rules
between its members, and every series against its profile. Items are anchored and cannot be changed, so run it
before you deploy a new version. It computes no value.

| Option | Effect |
| --- | --- |
| `--sources <module>` | Also load the sources module and check that it computes every series. This runs the module's code |
| `--profile <file>` | A profile the package does not ship (repeatable). Without its file, a series of such a profile is only warned about |
| `--previous <file>` | The methodology version this one replaces: new content needs a new name, a series keeps its kind and unit, and a flow its `series_start` |
| `--feeds <file>` | Check every feed of a [feeds file](several-feeds.md), each with the sources and profiles it names there, and that they can be under one base URL. A sources module that several feeds name is opened and closed once. The check reads no key list (`retired_keys`) and no state directory, and does not compare the keys of the feeds, so a start can still refuse a key, a `state_dir`, or a methodology name that items of another feed cite |
| `--feed <feed_id>` | With `--feeds`: only this feed. `--previous` needs it |
| `--json` | Print one JSON document: `ok`, `methodology` (with its SHA-256), `errors`, `warnings`. With `--feeds`: `ok`, `feeds` (that document for each feed id) and `errors` |

| Exit code | Meaning |
| --- | --- |
| 0 | No errors; there can be warnings |
| 1 | Errors. With `--feeds`, a methodology, sources or profile file of a feed that cannot be read is an error of that feed, and the others are still checked |
| 2 | A usage error, or a file it needs could not be read, or a sources module never finishes loading |

## cadf serve

```text
cadf serve
```

Runs the reference publisher service until SIGINT or SIGTERM. It takes no options: `CADF_*` environment
variables configure it, and `cadf serve --help` lists them. It exits 0 when it was stopped, and 2 when its
configuration is not valid or it could not start. The guide is [Run a publisher](publishing.md).

## cadf party

```text
cadf party new-key <file>
cadf party show-key
cadf party create <name> --participant <id>
```

For a publisher whose party is on someone else's participant and who keeps the party's key
([Hold your party's key yourself](own-party-key.md)).

- **`new-key`** makes a key, writes its seed to a new file that only you can read, and prints the public key. It never writes
  over a file.
- **`show-key`** prints the public key and the fingerprint of the seed in `CADF_LEDGER_PARTY_SEED`.
- **`create`** creates the party `<name>::<fingerprint>` and prints its id. `--participant` is the id of the participant that
  is to host it. What the participant is about to register is checked before the key signs it.

`create` reads `CADF_LEDGER_PARTY_SEED`, `CADF_LEDGER_SYNCHRONIZER_ID`, `CADF_LEDGER_JSON_API_URL` and
[the ledger's credentials](#on-canton).

| Exit code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | The participant could not be reached, refused, or answered something else than was asked |
| 2 | A usage error, or the file exists or cannot be written |

## Operating a running service

```text
cadf correct <as_of> --series <key>... [--withdraw] --reason <text> --author <who> [--state-dir <dir>] [--feed <feed_id>]
cadf freeze <series> --reason <text> --author <who> [--state-dir <dir>] [--feed <feed_id>]
cadf unfreeze <series> --reason <text> --author <who> [--state-dir <dir>] [--feed <feed_id>]
cadf requests [--state-dir <dir>] [--feed <feed_id>] [--json]
```

- **`cadf correct`** asks for a correction of one snapshot, by its `as_of` (a date alone means its midnight UTC): the service computes the named series again from the
  sources and publishes them as a new revision. Put the source right first; the value is never given here. With `--withdraw`
  it takes the values back and gives none ([Withdraw a value](operating.md#withdraw-a-value)).
- **`cadf freeze`** holds a series at its last released value, and **`cadf unfreeze`** lifts that. The items
  name a methodology version that states the freeze, so it is public.
- **`cadf requests`** shows the requests that wait, the files among them it cannot read, those refused and why,
  every correction, and the freezes in force. Its output is restricted: it prints people's reasons, and a refusal
  can quote source data.

The first three write one request file into the state directory and change nothing else. The running service
takes the requests up at its next sweep, oldest first. Run them where that directory is, in the container or on
the machine that holds the volume, as the user the service runs as: it must be able to read the file.

| Option | Effect |
| --- | --- |
| `--series <key>` | A series to correct, as the methodology lists it (repeatable). With dimensions: `key:name=value` |
| `--withdraw` | For `correct`: take the values back instead of computing them again |
| `--tag <tag>` | For `freeze` and `unfreeze`: every series that carries this tag, instead of one series |
| `--reason <text>` | Why. Kept in the state directory, never published |
| `--author <who>` | Who asks. Kept with it |
| `--state-dir <dir>` | The service's state directory (default `CADF_STATE_DIR`, else `./cadf-state`) |
| `--feed <feed_id>` | The feed. Required when the service publishes [several](several-feeds.md) |
| `--json` | For `requests`: one JSON document, with every freeze change ever made |

| Exit code | Meaning |
| --- | --- |
| 0 | The request is filed, or the list is printed |
| 1 | The request is refused, with the reason; nothing was filed |
| 2 | A usage error, or the directory is not a service's, or cannot be read or written |

[Operate a feed](operating.md) says when to use each, and what it does to the feed.
