# CadfDeclaration

The on-ledger anchor of a CADF snapshot: one Daml template, `Cadf.Declaration:CadfDeclaration`,
with no choices and no dependency beyond `daml-prim` and `daml-stdlib`, so the DAR is small and
vets on any participant. The CADF specification's section 6 says how a publisher fills it
(the specification lives in Fairmint/apiv2 `packages/cadf/spec/SPEC.md` until it moves here).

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

## Build and test

Install `dpm` with the SDK version in `daml.yaml`
(`curl -sSfL https://get.digitalasset.com/install/install.sh | sh -s 3.4.11`; Java 17 or later
runs the tests), then:

```bash
dpm build --all             # from this directory
(cd test && dpm test)       # Daml Script tests
sha256sum .daml/dist/cadf-declaration-0.1.0.dar
dpm inspect-dar --json .daml/dist/cadf-declaration-0.1.0.dar | jq -r .main_package_id
```

The build is reproducible: the same source and SDK version give the same bytes, so a rebuild must
match the SHA-256 recorded in the specification. Any source or SDK change gives a new package id;
release it as a new version that upgrades the old one (new fields only as trailing `Optional`
fields), never as a replacement under the same version.

## Released DAR

CI rebuilds the DAR on every push and fails unless its SHA-256 and package id are recorded here.

| Version | File | SHA-256 | Package id |
| --- | --- | --- | --- |
| 0.1.0 | `cadf-declaration-0.1.0.dar` | `0484d2771ec92c0c9087550618042b03588def7319b95565e46d8f46b16665c9` | `16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d` |

Vetted on DevNet on the Intellect participant (Fairmint/canton `config/third-party-dars.yaml`,
entry `cadf-declaration-0.1.0`). A tag `daml-v<version>` attaches the DAR and a `SHA256SUMS` file to
the GitHub release ([`../.github/workflows/daml.yml`](../.github/workflows/daml.yml)).
