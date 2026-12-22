# Profile `<name>` `<major>.<minor>`

Copy this page and `profile.json` (schema:
[`../schema/profile.schema.json`](../schema/profile.schema.json)) into
`profiles/<name>/` to propose a profile.

- **Kind:** `public_aggregate` or `restricted` ([below](#choosing-the-kind)).
- **Asset class:** the `asset.asset_class` its items use.
- **Name:** one label that no other profile has ([below](#choosing-the-name)).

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

## Choosing the kind

- **`public_aggregate`**: every item is one public number over everything the
  publisher operates. A validator refuses an item that is not `public`, is
  aggregated below `publisher`, has no release rule, uses a dimension named
  after a company, register, holder or position, or names one security
  (`isin`, `cusip`, `cip0056-instrument`) (SPEC.md section 11).
- **`restricted`**: a validator checks the vocabulary and **no disclosure
  rule at all**. It does not check that the items are kept from the public
  either.

A profile about single assets (a fund's net asset value, a token's supply)
does not fit `public_aggregate`, because its items name one asset. In 0.3
`restricted` is the only kind it can use, even when its items are public by
design. Its page then states the disclosure rules in full and says that a
validator does not check them. A kind for public data about one asset needs a
change to the standard; ask for it with the "Spec or profile proposal" issue.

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

An item id holds the metric and the dimensions, not the asset, so a feed
cannot publish one key for two assets with the same dimensions, even when
each methodology entry has its own `asset` (SPEC.md sections 3.1 and 3.4). A
profile whose publishers cover many assets says which of these they use:

- **One feed per asset**, under one base URL, when each asset stands on its
  own. Discovery lists every feed, and each feed's methodology names its
  asset. The profile needs nothing for it.
- **A dimension**, when the assets are parts of one whole. The profile
  declares it with every value it can have (`fund`: `alpha`, `beta`). A value
  is a lowercase short name, not an ISIN. An extension key can have any value
  its methodology states.

Under `public_aggregate` the assets are groups the publisher names itself
(`registry-scoped`), never single securities.

## Disclosure rules

State what an item may never carry, which aggregation level is required,
and which release rule parts (SPEC.md, "Release rules") a value must pass
before it moves.

## Methodology notes

State what the publisher's methodology must define for each metric (scope,
cutoff, source), since it is hashed into every declaration.
