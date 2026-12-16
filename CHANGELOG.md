# Changelog

Changes to the `@fairmint/cadf` npm package. The Daml package (`cadf-declaration`) is versioned
separately: see [`daml/README.md`](daml/README.md).

Merges to `main` publish releases. A pull request that bumps `version` in `package.json` releases
that version and moves the notes under "Unreleased" to a heading for it. Any other merge that
changes what ships releases the next patch, and its notes stay under "Unreleased" until the next
bump; a merge of docs, the demo or tests alone releases nothing. The
`ts-v<version>` tag on a merge commit says which version shipped it.

## Unreleased

- Pins cadf-declaration 0.6.0 (`b5cf3630…`), which replaces 0.5.0 and is not a smart contract
  upgrade of it. Advances send only the new snapshot (`CadfDeclaration_Advance` with `snapshot`),
  not the whole next declaration; observer changes use `CadfDeclaration_RemoveObservers` and
  `CadfDeclaration_AddObservers`. Declarations carry `revision`, which the validator compares with
  the snapshot's, and always carry `history`: the ledger client refuses keep-active declarations.
  `CadfDeclaration_Extend` and `CadfDeclaration_ChangeObservers` are gone.
- The package is now public on npm (`publishConfig.access` is `public`); installing it needs no token.
- `runJob` finishes a daily snapshot decided but not anchored under the methodology it was decided
  with (`methodologyFor`), instead of failing every sweep once the freezes changed. A changed
  methodology file is recovered only if the host's `methodologyFor` resolves earlier files; no
  methodology found fails the run, naming the hash.

## 0.12.0

The first release with release notes; notes for later releases start here. `@fairmint/cadf`
contains:

- The Canton Asset Data Feed (CADF) specification, spec version 0.3 (`spec/SPEC.md`,
  `spec/VERIFY.md`), its JSON schemas, profiles, examples and test vectors.
- The validator and the `cadf` CLI (`@fairmint/cadf/validate`), which checks a feed from its public
  routes and, with ledger access or through explicit disclosure, its declarations on Canton.
- The publisher library (`@fairmint/cadf/publisher`, `/rules`, `/canton`, `/server`, `/sinks`,
  `/runtime`) and the publisher service example.
- The browser-safe consumer (`@fairmint/cadf/consumer`, `/core`) and a test feed
  (`@fairmint/cadf/testing`).
- The Canton anchor: the Daml package `cadf-declaration` 0.5.0, package id
  `2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090`, which publishers and every
  observer's participant vet ([`daml/README.md`](daml/README.md)), and its Daml JS bindings
  (`@fairmint/cadf/daml-js`).

It recognises only that package: a validator, checker or daml-js lookup that named an earlier
`cadf-declaration` package id moves to 0.5.0.
