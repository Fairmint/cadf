# Changelog

Changes to the `@fairmint/cadf` npm package. The Daml package (`cadf-declaration`) is versioned
separately: see [`daml/README.md`](daml/README.md).

Merges to `main` publish releases. A pull request that bumps `version` in `package.json` releases
that version and moves the notes under "Unreleased" to a heading for it. Any other merge that
changes what ships releases the next patch, and its notes stay under "Unreleased" until the next
bump; a merge of docs, the demo or tests alone releases nothing. The
`ts-v<version>` tag on a merge commit says which version shipped it.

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
  (`@fairmint/cadf/daml-js`). Declarations created under the earlier vetted releases 0.1.0, 0.2.0
  and 0.4.0 are still on the ledger: the validator (`DECLARATION_RELEASES`,
  `KNOWN_DECLARATION_PACKAGES`) and the bindings recognize their package ids, and
  `CADF_CHECK_PACKAGES` lists 0.2.0, 0.4.0 and 0.5.0.
