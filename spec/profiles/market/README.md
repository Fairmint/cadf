# Profile `market` 0.1 (draft)

What a token traded on the venues that trade it, published by someone who
reads those venues. Version 0.1 has one metric, volume, and one asset class,
`commodity`: tokenized metals such as gold and silver.

- **Kind:** `general`. An item is about one token, usually a CIP-0056
  instrument, and the publisher does not operate the venues.
- **Asset class:** `commodity`.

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

No item may carry a trader, a party, an account or a single trade. A
validator does not check this. The figures come from data the venues publish,
so no release rule is needed; a publisher that has a venue's private data
states the rule it uses.

## Methodology notes

The publisher's methodology states:

- the venues it covers, and the ones it knows of and leaves out, with the
  reason;
- for each venue, the source of the figure and how it is computed;
- how a trade is valued in dollars, and which stablecoins count as one
  dollar;
- whether private and request-for-quote trades and derivatives are in;
- what happens to trades that a venue reports after the figure is published.
