# Profile `equity` 0.1 (draft)

A public aggregate profile for private-company equity registers. Every
item is one aggregate across all the registers a publisher operates.

**Status: draft.** A changed meaning is always a new key, never a new
definition of an old one. Further metrics are added as profile revisions, by
pull request to this repository (see
[`CONTRIBUTING.md`](../../../CONTRIBUTING.md)).

The machine-readable list is [`profile.json`](profile.json).

| Metric | Unit | Kind | Dimensions | Meaning |
| --- | --- | --- | --- | --- |
| `equity/shares_outstanding` | `shares` | point | `class_type`: `common`, `preferred`, `all` | Outstanding quantity across all registers at `as_of`, one item per `class_type`; a scale measure, not a value |
| `equity/shares_issued` | `shares` | flow | none | Quantity issued across all registers in `[period_start, period_end)`: the start included, the end excluded |
| `equity/holders_count` | `count` | point | none | Holders of record at `as_of`, summed across registers |
| `equity/valuation_usd` | `usd` | point | none | Sum over the companies in scope of the valuation recorded at each company's most recent priced round |

`class_type` is an OCF stock class type (`common`, `preferred`) or `all` for
the total. Only `equity/shares_outstanding` is split by class and every one
of its items carries `class_type`. The other metrics carry no dimensions,
which their item ids write as `all`.

The profile is a vocabulary. A publisher publishes the metrics its
methodology lists, which may be a subset: a publisher whose daily share
totals would expose one register's change does not publish them.

## Disclosure rules

- `privacy.visibility` is `public` and `privacy.aggregation` is `publisher`.
- No item may carry a company, register, holder or position identifier, a
  per-company figure or a share price. No asset id may name a single
  security (`isin`, `cusip`, `cip0056-instrument`).
- There is no `company` dimension: any company-level item would let a reader
  count and identify registers.
- Every item names its release rule in `privacy.suppression`. A value that
  could expose one register needs a rule that stops a single company's change
  from showing, such as `quarter_start` with `round_down` and
  `large_change_holdout`. The rule, its parameters and the threshold for each
  total are in the methodology, hashed into every declaration.
- These rules apply to every item that names this profile, extension items
  (SPEC.md section 3.2) included.

## Methodology notes

- `equity/valuation_usd` states its valuation rule (a company's most recent
  priced round) and the rule that decides which companies are in scope,
  without naming any company.
- `equity/holders_count` states how a holder is counted (once per register,
  so a holder in two registers counts twice).
- Each total states its large-change threshold, if any, and what a company
  held out counts at (its last included value, zero for a new company).
