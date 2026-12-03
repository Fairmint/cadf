# Profile `<name>` `<major>.<minor>`

Copy this page and `profile.json` (schema:
[`../schema/profile.schema.json`](../schema/profile.schema.json)) into
`profiles/<name>/` to propose a profile.

- **Kind:** `public_aggregate` or `restricted`.
- **Asset class:** the `asset.asset_class` its items use.

| Metric | Unit | Kind | Dimensions | Meaning |
| --- | --- | --- | --- | --- |
| `<name>/<metric>` | `<unit>` | point or flow | `<key>`: allowed values | One sentence |

Every key is `<name>/<metric>`, where `<name>` is the profile name (one
label, no dot). DNS-prefixed extension keys (SPEC.md section 3.2) are not
listed in a profile.

## Disclosure rules

State what an item may never carry, which aggregation level is required,
and which release rule parts (SPEC.md, "Release rules") a value must pass
before it moves.

## Methodology notes

State what the publisher's methodology must define for each metric (scope,
cutoff, source), since it is hashed into every declaration.
