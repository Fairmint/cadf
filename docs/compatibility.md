# Compatibility

[Docs](README.md) › Compatibility

CADF has four version numbers. They move separately. All are 0.x and may still change: see
[`CHANGELOG.md`](../CHANGELOG.md) for changes.

| Version | Names | Where you see it |
| --- | --- | --- |
| Specification (`spec_version`) | The format of every document, and the rules for checking it | In each document a feed serves |
| Package (`@fairmint/cadf`) | The SDK and the `cadf` command | `cadf --version`, git tag `ts-v<version>` |
| Contract (`cadf-declaration`) | The Daml package of the declaration on Canton | Its package id ([`daml/README.md`](../daml/README.md)), git tag `daml-v<version>` |
| Profile (such as `equity-aggregate/0.1`) | A vocabulary of metrics | In each item |

## Which work together

| `@fairmint/cadf` | Specification | `cadf-declaration` | Signatures |
| --- | --- | --- | --- |
| 0.22 | 0.6 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.21 | 0.5 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.20 | 0.4 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.19 | 0.4 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.18 | 0.3 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.17 | 0.3 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.16 | 0.3 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.15 | 0.3 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.14 | 0.3 | 0.6.0 | Ed25519, ML-DSA-65 |
| 0.13 | 0.3 | 0.6.0 | Ed25519 |
| 0.12 | 0.3 | 0.5.0 | Ed25519 |

- **A reader and a feed.** 0.22 reads feeds of 0.5 and 0.6, and 0.21 reads a 0.6 feed until its first withdrawal. From
  then on it refuses the whole archive of that snapshot: one that has the snapshot already goes on to show the withdrawn value, and one that
  has not gets none of its items. A reader goes on to read later versions of the same major, and ignores the
  members it does not know ([SPEC 13](../spec/SPEC.md#13-versions)). It refuses another major, and 0.4 and earlier, with a
  message that names both versions. A feed keeps its id and its log when it moves to a later version.
- **Signatures.** 0.13 and earlier refuse a discovery document that lists an ML-DSA-65 key.
- **The contract** matters to a publisher, to its observers, and to whoever checks on the ledger. A plain
  reader over HTTPS does not need it. 0.6.0 is not an upgrade of 0.5.0:
  [a feed starts a new log](history-log.md#retiring-a-release-that-is-not-an-upgrade).
- **Saved data.** 0.22 goes on from what 0.21 saved, in the publisher and in the consumer. 0.21 starts anew: a feed of specification 0.5 is a new feed, with a new feed id, a new store and a new
  consumer state. So did 0.19. 0.20 reads what 0.19 saved, and 0.18 what 0.14 to 0.17 saved.

## Upgrading

Upgrade readers before publishers, so that nobody meets a document it cannot read. For a feed on the
ledger, the publisher's participant and every observer's vet a new contract package first.

## Platforms

| | Works on | Tested in CI |
| --- | --- | --- |
| Node.js | 22 and later | 22 and 24, on Linux |
| Browsers and workers | Current ones, for the [modules marked browser-safe](../README.md#modules) | The [demo site](https://fairmint.github.io/cadf/) is built and its code is tested in Node.js, not in each browser |
| macOS, Windows | The library and the CLI. Run the publisher service on Linux: Windows cannot sync a directory, so there a power cut can lose the last write | 24, on the current runner of each |
| Other languages | Write a reader from [SPEC](../spec/SPEC.md) and [VERIFY](../spec/VERIFY.md), and check it with the [test vectors](../vectors/README.md); or read the output of [`cadf export`](cli.md#cadf-export) | |

## The public interface

This describes what is meant for use from outside. It promises no compatibility while everything is 0.x.

- **Public:** what an entry point in `package.json` `exports` exports, the commands with their options, exit codes and
  `--json` members, the `CADF_*` variables, the files under `spec/` and `vectors/`, and the error `code`s.
- **Not public:** the text of messages, the text report of `cadf validate`, and anything under `src/internal/`.
