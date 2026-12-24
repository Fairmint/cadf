# Profile `<name>` `<major>.<minor>`

Copy this page and `profile.json` (schema:
[`../schema/profile.schema.json`](../schema/profile.schema.json)) into
`profiles/<name>/` to propose a profile.

- **Kind:** `general` or `public_aggregate` ([below](#choosing-the-kind)).
- **Asset class:** the `asset.asset_class` its items use, when they share one.
- **Name:** one label that no other profile has ([below](#choosing-the-name)).

| Metric | Unit | Kind | Dimensions | Meaning |
| --- | --- | --- | --- | --- |
| `<name>/<metric>` | `<unit>` | point or flow | `<key>`: allowed values, or any | One sentence |

Every key is `<name>/<metric>`, where `<name>` is the profile name (one
label, no dot). DNS-prefixed extension keys (SPEC.md section 3.2) are not
listed in a profile.

The kind is `point` (a level at an instant) or `flow` (an amount over the
item's period `[period_start, period_end)`), and every methodology entry
that publishes the key states the same kind (SPEC.md section 3.3). A flow's
name SHOULD be a past-participle event (`shares_issued`); a measurement unit
(`bytes`, `cc`, `usd`) goes only in the unit, never in a new key's name, and
a point that counts things MAY end in `_count`; keys registered before this
rule (such as `equity-aggregate/valuation_usd`) keep their names. Before 1.0 a key MAY be retired at any
time; from 1.0 it is deprecated first, with a sunset date, and retired at
the sunset. A retired key's row is removed, and the key is never used again.

## Choosing the kind

- **`general`**: for any numbers, such as a fund's net asset value or a
  token's supply. A validator checks the vocabulary only. When the page states
  rules about what an item may not carry, it says that a validator does not
  check them.
- **`public_aggregate`**: every item is one number over everything the
  publisher operates. A validator refuses an item that is aggregated below
  `publisher`, names no release rule, or names one security (`isin`, `cusip`,
  `cip0056-instrument`) (SPEC.md section 11).

## Choosing the name

The schema accepts any single label of lowercase letters, digits and inner
hyphens, up to 63 characters, with no dot
(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`). It does not reserve names, and an
item cites a profile by name and version only. Two profiles with one name
cannot be told apart, and a validator that knows one of them checks the
other's items against it.

A name is registered once its directory is merged under `spec/profiles/`. A
profile that is not registered SHOULD have a distinctive name, such as one
that starts with its author's (`example-fund`, not `fund`), and keep it if it
is registered later. A plain word for an asset class is for a registered
profile that several publishers share.

## Publishing about many assets

An item id holds the metric and the dimensions, not the asset (SPEC.md
section 3.4). A profile whose publishers cover many assets says which of
these they use:

- **A dimension** that names the asset (`instrument`, with an empty list of
  allowed values, so any value is valid).
- **One feed per asset**, under one base URL, when each asset stands on its
  own. The profile needs nothing for it.

## Disclosure rules

State what an item may never carry, and which release rule
(SPEC.md section 4.3) a value should have.

## Methodology notes

State what the publisher's methodology must define for each metric (scope,
source), since it is hashed into every declaration.
