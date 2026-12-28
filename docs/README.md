# CADF documentation

New here? Read [CADF in one page](concepts.md), then follow one of the three paths.

```mermaid
flowchart LR
  concepts["CADF in one page"] --> read["Read a feed"]
  concepts --> publish["Run a publisher"]
  concepts --> implement["Implement CADF<br/>in another language"]
  read --> trust["What verification proves"]
  read --> warehouse["Load a warehouse"]
  publish --> deploy["Deploy a publisher"]
  deploy --> operate["Operate a feed"]
  implement --> spec["SPEC, VERIFY and vectors"]
  click concepts "https://github.com/Fairmint/cadf/blob/main/docs/concepts.md"
  click read "https://github.com/Fairmint/cadf/blob/main/docs/consuming.md"
  click publish "https://github.com/Fairmint/cadf/blob/main/docs/publishing.md"
  click implement "https://github.com/Fairmint/cadf/blob/main/docs/implementing.md"
  click trust "https://github.com/Fairmint/cadf/blob/main/docs/trust.md"
  click warehouse "https://github.com/Fairmint/cadf/blob/main/docs/data-platform-mapping.md"
  click deploy "https://github.com/Fairmint/cadf/blob/main/docs/deploying.md"
  click operate "https://github.com/Fairmint/cadf/blob/main/docs/operating.md"
  click spec "https://github.com/Fairmint/cadf/blob/main/spec/SPEC.md"
```

## Read a feed

| Page | Read it to |
| --- | --- |
| [Read a feed](consuming.md) | Follow a feed in JavaScript or TypeScript, and test your integration |
| [What verification proves](trust.md) | Decide whom you trust, confirm a feed on Canton, notice a stale one |
| [Load a warehouse](data-platform-mapping.md) | Get verified rows into Python, SQL or a data platform |
| [Reader reference](consuming-advanced.md) | Shrink the saved state, tune requests, build on the parts |

## Publish a feed

| Page | Read it to |
| --- | --- |
| [Run a publisher](publishing.md) | Try the example feed, then publish your own data and your own asset class |
| [Deploy a publisher](deploying.md) | Connect Canton and a signing key, run the image, monitor and back up |
| [Hold your party's key yourself](own-party-key.md) | Publish through a participant that someone else runs, with no validator of yours |
| [Several feeds in one service](several-feeds.md) | Serve more than one feed from one process |
| [Publish from your own code](library.md) | Build the parts into a service, store or web framework of yours |

## Operate a feed

| Page | Read it to |
| --- | --- |
| [Operate a feed](operating.md) | Know what each run does; correct, freeze or change a metric |
| [Troubleshooting](troubleshooting.md) | Look up an error code, unblock a stuck snapshot, restore a store |
| [The history log on Canton](history-log.md) | See how snapshots are anchored, and move to a new contract release |

## Implement CADF

| Page | Read it to |
| --- | --- |
| [Implement CADF in another language](implementing.md) | Find your way through the specification, the schemas and the test vectors |

## Reference

| Page | What |
| --- | --- |
| [The `cadf` command](cli.md) | Every command, option and exit code |
| [API reference](https://fairmint.github.io/cadf/api/) | Every function and type, one page per entry point |
| [Specification](../spec/SPEC.md) and [VERIFY](../spec/VERIFY.md) | The rules, and how to check a feed by them |
| [Compatibility](compatibility.md) | Which versions and platforms work together |
| [`CadfDeclaration`](../daml/README.md) | The Daml contract |
| [Changelog](../CHANGELOG.md) | What changed |

The guides explain; the [specification](../spec/SPEC.md) decides. Where the two differ, the specification
wins. A coding agent can start from [`llms.txt`](../llms.txt).
