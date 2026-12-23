# Extension registry

Extension keys (`<dns-name>/<name>`, [SPEC 3.2](../spec/SPEC.md#32-metric-keys-and-extensions))
need no approval: a publisher uses a DNS name it controls. Registering them here lets other
publishers and consumers find and reuse them.

To register, open a pull request that adds `extensions/<dns-name>/README.md` with one row per key:

| Key | Unit | Kind | Dimensions | Definition |
| --- | --- | --- | --- | --- |
| `example.com/widgets_count` | `count` | point | none | Widgets in stock at the cutoff, across all sites |
| `example.com/widgets_shipped` | `count` | flow | none | Widgets shipped, with a shipping time in the period |

- **Kind** is `point` or `flow` and matches the `kind` of the methodology entry that publishes the
  key ([SPEC 3.3](../spec/SPEC.md#33-points-and-flows)). A point is a level at the cutoff; a flow is
  an amount over the item's period. The registry is informative: a validator reads the kind from the
  methodology, which the item's hash fixes.
- **Naming.** A flow's name SHOULD be a past-participle event (`widgets_shipped`,
  `shares_issued`), and a point's SHOULD name what is counted or measured. A measurement unit
  (`bytes`, `cc`, `usd`, ...) goes only in **Unit**, never in a new key's name (`traffic_charged`
  in `bytes`, not `traffic_bytes`); a point that counts things MAY end in `_count`
  (`widgets_count`). Keys registered before this rule, such as `equity/valuation_usd`, keep their
  names: a registered key never changes.
- **Definition** says what is counted and, for a flow, which event places it in a period. A flow
  whose source sees the period edges only approximately states its edge rule, measured so adjacent
  periods add up.

A registered key never changes meaning; a new meaning is a new key. See
[`CONTRIBUTING.md`](../CONTRIBUTING.md#profiles-and-extensions).

## Retired keys

The registry lists the keys in use. Before 1.0 a key MAY be retired in a minor version, with no
deprecation period. From 1.0 a key is first deprecated, with a sunset date at least one minor
version later, and is retired at the sunset. A retired key's row is removed, and the key is never
used again, with any meaning.

Registered: [`fairmint.com`](fairmint.com/README.md), Fairmint's own counts and Canton activity.
