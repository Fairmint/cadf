## What and why

<!-- What this changes, and the problem it solves. Link the issue or proposal. -->

## Checklist

- [ ] Tests cover the change.
- [ ] `bun run typecheck && bun run lint && bun run test && bun run build` pass (and the demo's
      checks, if `demo/` or the consumer changed).
- [ ] Generated files are regenerated (`bun run spec`, `bun run vectors`) if a schema, profile or
      vector changed.
- [ ] `CHANGELOG.md` has a line under "Unreleased"; a breaking change says how to migrate.
- [ ] Docs and spec are updated where behaviour changed.
