# CadfDeclaration

The on-ledger anchor of a CADF snapshot: one Daml template, `Cadf.Declaration:CadfDeclaration`,
with one nonconsuming choice (`CadfDeclaration_Check`, since 0.2.0) and no dependency beyond
`daml-prim` and `daml-stdlib`, so the DAR is small and vets on any participant. Section 6 of the
[CADF specification](../spec/SPEC.md#6-declaration-and-anchor) says how a publisher fills it.

## Layout

| Path | What |
| --- | --- |
| `daml.yaml`, `daml/Cadf/Declaration.daml` | The contract package `cadf-declaration`. This is the DAR publishers upload |
| `test/` | `cadf-declaration-test`: Daml Script tests. It depends on `daml-script` and on the contract DAR, so the contract DAR does not |
| `multi-package.yaml` | Builds both with `dpm build --all` |

## Fields

| Field | Type | Rule |
| --- | --- | --- |
| `publisher` | `Party` | Sole signatory |
| `observers` | `[Party]` | Observers. Each observer's participant must vet this package first |
| `feedId` | `Text` | Non-empty |
| `asOf` | `Time` | The instant the snapshot describes |
| `specVersion` | `Text` | For example `0.1` |
| `profiles` | `[Text]` | For example `["equity/0.1"]` |
| `methodologyHash` | `Text` | 64 lowercase hexadecimal characters |
| `mode` | `Mode` (`Root` or `Full`) | |
| `merkleRoot` | `Text` | 64 lowercase hexadecimal characters |
| `items` | `[Text]` | Empty in `Root` mode, non-empty in `Full` mode |
| `signingKeyId` | `Text` | Key that signs the served items |
| `supersedes` | `Optional (ContractId CadfDeclaration)` | Set on a correction |

The publisher never archives a declaration. The template cannot stop a signatory from archiving
its own contract, so this is a publisher rule, and a validator reports a declaration that is no
longer active.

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
  check pins by package id (0.2.0): the exercise runs with that package, whichever version
  created the declaration, and the publisher's participant confirms it. A checker never relies on
  the package name alone, which would run whatever version the participants prefer: it sends the
  package id as its package selection preference and checks the exercised event's package.
  Observers are not informees of the check, so their participants need not.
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
sha256sum .daml/dist/cadf-declaration-0.2.0.dar
dpm inspect-dar --json .daml/dist/cadf-declaration-0.2.0.dar | jq -r .main_package_id
```

The build is reproducible: the same source and SDK version give the same bytes, so a rebuild must
match the SHA-256 recorded in the specification. Any source or SDK change gives a new package id;
release it as a new version that upgrades the old one (smart contract upgrade: new fields only as
trailing `Optional` fields, new choices and new data types allowed), never as a replacement under
the same version.

Every version must upgrade the one before it, so a declaration created under an older version
can be exercised through the newer one. CI rebuilds the previous release from its source commit,
checks it against the table below and runs `dpm upgrade-check --both <previous DAR> <new DAR>`
([`../.github/workflows/daml.yml`](../.github/workflows/daml.yml)).

## Released DAR

CI rebuilds the DAR on every push and fails unless its SHA-256 and package id are recorded here.

| Version | File | SHA-256 | Package id |
| --- | --- | --- | --- |
| 0.1.0 | `cadf-declaration-0.1.0.dar` | `0484d2771ec92c0c9087550618042b03588def7319b95565e46d8f46b16665c9` | `16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d` |
| 0.2.0 | `cadf-declaration-0.2.0.dar` | `905628e18c9c9b6c10a7235d5162993629980b97d78153a46d5767e56f83e457` | `f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85` |

0.2.0 adds `CadfDeclaration_Check` and upgrades 0.1.0: fields and `ensure` are unchanged.

A tag `daml-v<version>` attaches the DAR and a `SHA256SUMS` file to the GitHub release
([`../.github/workflows/daml.yml`](../.github/workflows/daml.yml)).
