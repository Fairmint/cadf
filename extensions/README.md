# Extension registry

Extension keys (`<dns-name>/<name>`, [SPEC 3.2](../spec/SPEC.md#32-metric-keys-and-extensions))
need no approval: a publisher uses a DNS name it controls. Registering them here lets other
publishers and consumers find and reuse them.

To register, open a pull request that adds `extensions/<dns-name>/README.md` with one row per key:

| Key | Unit | Kind | Dimensions | Definition |
| --- | --- | --- | --- | --- |
| `example.com/widgets_count` | `count` | point | none | Widgets in stock at the cutoff, across all sites |

A registered key never changes meaning; a new meaning is a new key. See
[`CONTRIBUTING.md`](../CONTRIBUTING.md#profiles-and-extensions).

Registered: [`fairmint.com`](fairmint.com/README.md), Fairmint's own counts and Canton activity.
