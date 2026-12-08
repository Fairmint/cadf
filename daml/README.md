# CadfDeclaration

The on-ledger anchor of a CADF snapshot: one Daml template, `Cadf.Declaration:CadfDeclaration`,
with a nonconsuming check choice (`CadfDeclaration_Check`, since 0.2.0), a consuming advance
choice (`CadfDeclaration_Advance`, since 0.3.0), a nonconsuming extend choice
(`CadfDeclaration_Extend`, since 0.4.0) and no dependency beyond `daml-prim` and `daml-stdlib`,
so the DAR is small and vets on any participant. Section 6 of the
[CADF specification](../spec/SPEC.md#6-declaration-and-anchor) says how a publisher fills it.

## Layout

| Path | What |
| --- | --- |
| `daml.yaml`, `daml/Cadf/Declaration.daml` | The contract package `cadf-declaration`. This is the DAR publishers upload |
| `test/` | `cadf-declaration-test`: Daml Script tests. It depends on `daml-script` and on the contract DAR, so the contract DAR does not |
| `upgrade-test/` | `cadf-declaration-upgrade-test`: declarations created under the previous release, advanced and extended through this one. Not in `multi-package.yaml`; see below |
| `multi-package.yaml` | Builds the contract and `test/` with `dpm build --all` |

## Fields

| Field | Type | Rule |
| --- | --- | --- |
| `publisher` | `Party` | Sole signatory |
| `observers` | `[Party]` | Observers. Each observer's participant must vet this package first |
| `feedId` | `Text` | Non-empty |
| `asOf` | `Time` | The instant the snapshot describes |
| `specVersion` | `Text` | For example `0.2` |
| `profiles` | `[Text]` | For example `["equity/0.1"]` |
| `methodologyHash` | `Text` | 64 lowercase hexadecimal characters |
| `mode` | `Mode` (`Root` or `Full`) | |
| `merkleRoot` | `Text` | 64 lowercase hexadecimal characters |
| `items` | `[Text]` | Empty in `Root` mode, non-empty in `Full` mode |
| `signingKeyId` | `Text` | Key that signs the served items |
| `supersedes` | `Optional (ContractId CadfDeclaration)` | Set on a correction |
| `history` | `Optional History` (since 0.3.0) | The feed's log as of this declaration; at least one entry, root 64 lowercase hexadecimal characters |

`History` has `size` (entries in the log, this declaration's included), `root` (the log's
RFC 6962 root over every snapshot root of the feed, in order, this declaration's last) and
`previous` (the declaration this one was created from through `CadfDeclaration_Advance` or
`CadfDeclaration_Extend`; none for a feed's first declaration).

Every snapshot must stay confirmable on the ledger for the life of the feed. A declaration
without a history does that by staying active: the publisher never archives it. The template
cannot stop a signatory from archiving its own contract, so this is a publisher rule, and a
validator reports such a declaration once it is no longer active. A declaration with a history
does it through the feed's active declaration, whose log commits to every earlier snapshot
root.

## Advance choice

`choice CadfDeclaration_Advance : ContractId CadfDeclaration with next : CadfDeclaration`,
controlled by the publisher, archives the declaration and creates `next` in the same transaction.
It refuses a `next` that names another publisher or feed, carries no history, or whose
`history.previous` is not the declaration being advanced; when the current declaration has a
history, `next`'s log must be exactly one entry longer. A declaration without a history (every
declaration created before 0.3.0) can advance into a log of any size, which is how a feed's
existing declarations move into one.

## Extend choice

`nonconsuming choice CadfDeclaration_Extend : ContractId CadfDeclaration with next : CadfDeclaration`
(since 0.4.0), controlled by the publisher, creates `next` and leaves the declaration active. It
applies exactly the rules of `CadfDeclaration_Advance` (one shared check).

A full-mode feed uses it, and only it, when `next` drops an observer of the current declaration:
archiving the current one would leave that observer no declaration to read, so it stays active
as the dropped observer's last one. Its log is a prefix of the newer logs, which validators check.
Every other step of a feed advances.

The log's root is not checked on the ledger: building and checking RFC 6962 trees is the
validator's job, against the archived snapshots. The choices check each step they make: the next
declaration links back to the one it follows and its log is one entry longer. They do not make a
feed's chain the only one: the publisher, as sole signatory, can still create a declaration with a
history directly, so a second chain for the same feed is possible on the ledger. One log per feed
is a publisher rule, like never archiving a declaration without a history; validators check it
off the ledger (every active declaration of a feed must commit to a prefix of the head's log).

## Check choice

`nonconsuming choice CadfDeclaration_Check : CadfDeclaration with checker : Party`, controlled by
`checker`, returns the declaration (`this`) and creates, archives and changes nothing.

Daml lets only a stakeholder fetch a contract, so without a choice a party that is neither the
publisher nor an observer could do nothing with a declaration, even holding its created-event
blob. With it, any party hosted on a participant connected to the declaration's synchronizer
exercises the check with the declaration as an explicitly disclosed contract (the archive's
`created_event_blob`, and its `template_id` and `synchronizer_id` when served). The publisher is
the signatory, so its participant confirms the exercise, and refuses it unless the declaration
is active; the submitting participant also checks that the blob authenticates against the
contract id. A successful check therefore proves the declaration exists, is active at that point
and holds the returned fields.

What a check costs and shows:

- It is a ledger transaction: the checker's participant pays its traffic.
- The participants of the checker and of the publisher must both vet the released version the
  check pins by package id (0.4.0, the newest release with the check): the exercise runs with
  that package, whichever version created the declaration, and the publisher's participant
  confirms it. A checker never relies on the package name alone, which would run whatever version
  the participants prefer: it sends the package id as its package selection preference and checks
  the exercised event's package. Observers are not informees of the check, so their participants
  need not.
- The publisher is an informee of every check: its participant sees which party checked, and
  when.

[VERIFY, "Check a declaration on Canton"](../spec/VERIFY.md#check-a-declaration-on-canton) gives
the exact Ledger JSON API request; `cadf validate --ledger --disclosure` sends it.

## Build and test

Install `dpm` with the SDK version in `daml.yaml`
(`curl -sSfL https://get.digitalasset.com/install/install.sh | sh -s 3.4.11`; Java 17 or later
runs the tests), then:

```bash
dpm build --all             # from this directory
(cd test && dpm test)       # Daml Script tests
sha256sum .daml/dist/cadf-declaration-0.4.0.dar
dpm inspect-dar --json .daml/dist/cadf-declaration-0.4.0.dar | jq -r .main_package_id
```

The build is reproducible: the same source and SDK version give the same bytes, so a rebuild must
match the SHA-256 recorded in the specification. Any source or SDK change gives a new package id;
release it as a new version that upgrades the old one (smart contract upgrade: new fields only as
trailing `Optional` fields, new choices and new data types allowed), never as a replacement under
the same version.

Every version must upgrade the one before it, so a declaration created under an older version
can be exercised through the newer one. CI rebuilds the previous release from its source commit,
checks it against the table below and runs `dpm upgrade-check --both <previous DAR> <new DAR>`
([`../.github/workflows/daml.yml`](../.github/workflows/daml.yml)). It does the same for 0.2.0,
the release every DevNet declaration was created under: 0.3.0 was never vetted, so DevNet
upgrades straight from 0.2.0. It then runs `upgrade-test/`, which creates declarations under
both releases and advances, extends and archives them through the new one. dpm builds a package
inside this directory's `multi-package.yaml` tree only if that file lists it, so run it from a
copy, with every DAR under `dars/` (the earlier ones from `git archive` of their source commits,
built with `dpm build`):

```bash
cp -r upgrade-test /tmp/upgrade-test && mkdir -p /tmp/upgrade-test/dars
cp <0.2.0 DAR> <0.3.0 DAR> .daml/dist/cadf-declaration-0.4.0.dar /tmp/upgrade-test/dars/
(cd /tmp/upgrade-test && dpm build && dpm test)
```

## Released DAR

CI rebuilds the DAR on every push and fails unless its SHA-256 and package id are recorded here.

| Version | File | SHA-256 | Package id |
| --- | --- | --- | --- |
| 0.1.0 | `cadf-declaration-0.1.0.dar` | `0484d2771ec92c0c9087550618042b03588def7319b95565e46d8f46b16665c9` | `16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d` |
| 0.2.0 | `cadf-declaration-0.2.0.dar` | `905628e18c9c9b6c10a7235d5162993629980b97d78153a46d5767e56f83e457` | `f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85` |
| 0.3.0 | `cadf-declaration-0.3.0.dar` | `190fcf59f6a62c13eb3607e4b355b381f7fe363709a2cb8de26e91007939b70b` | `61d7b2fca74e28cdd2c59f4c6c241cd97600e1070d5368d44a279506a991a4b7` |
| 0.4.0 | `cadf-declaration-0.4.0.dar` | `90c5f1301712f3f950ed00b85e09821c77dcad4229a07a9de9a943a6dced23fa` | `b35b75fbbb6c24ca9ba3cf04d38ec24e81ef480ea1683165521f1565a75aa32a` |

0.2.0 adds `CadfDeclaration_Check` and upgrades 0.1.0: fields and `ensure` are unchanged.

0.3.0 adds the trailing optional field `history`, the type `History`, the choice
`CadfDeclaration_Advance` and an `ensure` rule on `history`, and upgrades 0.2.0. A declaration
created under 0.1.0 or 0.2.0 has no history, so the new rule holds for it (`dpm upgrade-check`
warns that the precondition changed; the rule adds nothing for those). It was superseded by 0.4.0
before any participant vetted it: do not vet it.

0.4.0 adds the nonconsuming choice `CadfDeclaration_Extend` and upgrades 0.3.0 (and 0.2.0):
fields, types and `ensure` are unchanged. It is the release publishers vet and create with, and
the one a disclosure check pins.

A tag `daml-v<version>` attaches the DAR and a `SHA256SUMS` file to the GitHub release
([`../.github/workflows/daml.yml`](../.github/workflows/daml.yml)).
