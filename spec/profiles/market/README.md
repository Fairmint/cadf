# Profile `market` 0.1 (draft)

What an asset traded on the venues that trade it. Version 0.1 has one metric,
volume.

- **Kind:** `general`. An item is about one asset, such as a CIP-0056
  instrument.
- **Asset class:** any, such as a tokenized metal, a stablecoin or a stock.
- **Publisher:** anyone with the figures, such as a venue or someone who reads
  several.

**Status: draft.** A changed meaning is always a new key, never a new
definition of an old one. Further metrics may be added, by pull request to
this repository (see [`CONTRIBUTING.md`](../../../CONTRIBUTING.md)).

The machine-readable list is [`profile.json`](profile.json).

| Metric | Unit | Kind | Dimensions | Meaning |
| --- | --- | --- | --- | --- |
| `market/volume_traded` | `usd` | flow | `venue`: any | Dollar value of the asset's spot trades in `[period_start, period_end)` on one venue, or on every venue the publisher covers when `venue` is `all` |

`venue` is a short lowercase name that the publisher's methodology defines,
or `all` for the sum of the venues it covers. `all` is not the whole market:
the methodology says what it leaves out.

Only spot trades count: derivatives, such as perpetuals, are never in it.

A trade SHOULD be counted once, by the value of one side; when a venue's own
figure counts otherwise, the methodology says so. When two assets of the
feed are traded for each other, the trade is in the volume of both, so the
volumes of two assets are not added up.

`0` says that nothing was traded on the venue in the period. When the
publisher has no complete figure for a venue, it does not publish `0`: the
venue has no new item for that period. `all` is then the sum of the other
venues, or has no new item either, or the whole snapshot waits. The
methodology says which.

## Disclosure rules

No item may identify a trader, a party or an account. A validator does not
check this. Figures from data the venues publish need no release rule; a
publisher that has a venue's private data states the rule it uses.

## Methodology notes

The publisher's methodology states:

- the venues it covers, and the ones it knows of and leaves out, with the
  reason;
- for each venue, the source of the figure and how it is computed;
- how a trade is valued in dollars, and which stablecoins count as one
  dollar;
- whether private and request-for-quote spot trades are in;
- what happens to trades that a venue reports after the figure is published.
