# Instructions for coding agents

**Using CADF in another project?** Read [`llms.txt`](llms.txt) instead: this page is for changing this repository.

## Commands

Bun (the version in `package.json`) and Node.js 22 or later.

```sh
bun install
bun run typecheck && bun run lint && bun run test   # what CI runs first; `bun run format` fixes formatting
bunx vitest run test/docs.test.ts                   # one file; this one checks every link in the docs
```

`demo/` and `api-docs/` are packages of their own: `bun install` in them first
([`CONTRIBUTING.md`](CONTRIBUTING.md#setup)).

## Where things are

| Path | What | Rule |
| --- | --- | --- |
| `spec/` | The standard | Normative. A change needs a proposal, and schema, vector and test updates in the same pull request |
| `src/` | The SDK, one folder per entry point | `src/internal/` is never exported. `core`, `consumer` and `testing` run in browsers: no Node.js built-in |
| `docs/` | The guides ([index](docs/README.md)) | Informative. They explain the rules and link to them, and do not restate them |
| `llms.txt` | The map for agents that use the package | Lists every page of `docs/` |
| `vectors/`, `daml-js/`, `*.generated.ts` | Generated | Never edit by hand: [`CONTRIBUTING.md`](CONTRIBUTING.md#generated-files) has the command for each |

## Before you finish

- A behaviour change has a test, and a line under "Unreleased" in `CHANGELOG.md`. A breaking one says how to migrate.
- A new or removed export updates `test/__snapshots__/exports.test.ts.snap`.
- TypeScript samples in `README.md` and `docs/` compile in CI. A sample that needs a value it does not define declares it in a
  `<!-- prelude ... -->` comment just above.
- Examples are neutral: `example.com`, `example-publisher`, a warehouse of coffee. No company's names, parties or figures.
- Write documents in plain, short sentences. The common case is on view, and detail goes in `<details>` or on the page it
  belongs to.
- Merging to `main` publishes to npm when `src/`, `spec/`, `vectors/` or `package.json` changed
  ([Releases](CONTRIBUTING.md#releases)).
