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

The kind is `point` (a level at the cutoff) or `flow` (an amount over the
item's period `[period_start, period_end)`), and every methodology entry
that publishes the key states the same kind (SPEC.md section 3.3). A flow's
name SHOULD be a past-participle event (`shares_issued`); a measurement unit
(`bytes`, `cc`, `usd`) goes only in the unit, never in a new key's name, and
a point that counts things MAY end in `_count`; keys registered before this
rule (such as `equity/valuation_usd`) keep their names. Before 1.0 a key MAY be retired in a minor
version; from 1.0 it is deprecated first, with a sunset date, and retired at
the sunset. A retired key moves to a "Retired keys" table on this page, in
the format of [`extensions/README.md`](../../extensions/README.md#retired-keys),
and is never used again.

## Disclosure rules

State what an item may never carry, which aggregation level is required,
and which release rule parts (SPEC.md, "Release rules") a value must pass
before it moves.

## Methodology notes

State what the publisher's methodology must define for each metric (scope,
cutoff, source), since it is hashed into every declaration.
