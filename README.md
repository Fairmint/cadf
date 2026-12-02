# CADF: Canton Asset Data Feed

An open standard for publishing signed, Canton-anchored aggregate metrics about assets on Canton,
and its reference tooling. Apache-2.0.

| Path | What |
| --- | --- |
| [`daml/`](daml/) | `CadfDeclaration`, the contract that anchors each feed snapshot on the ledger, with its Daml Script tests |

The specification, JSON Schemas, test vectors, validator (`cadf validate`) and publisher library move
here from Fairmint/apiv2 (`packages/cadf`) next. Until then, that package is the reference.

## Build

See [`daml/README.md`](daml/README.md): `dpm build --all` and `dpm test` with the SDK version pinned in
`daml/daml.yaml`. CI ([`.github/workflows/daml.yml`](.github/workflows/daml.yml)) builds, tests, and
checks that the DAR reproduces the released SHA-256 and package id.
