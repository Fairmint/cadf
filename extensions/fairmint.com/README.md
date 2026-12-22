# fairmint.com

Extension metrics of Fairmint's feed (`fairmint`, published in the `equity/0.1` profile). Each is a
figure about Fairmint itself and contains no customer data. Items carry `trust` `declared`: the
numbers come from Fairmint's own records, and each is published daily, exact. See the
[registry rules](../README.md).

| Key | Unit | Kind | Dimensions | Definition |
| --- | --- | --- | --- | --- |
| `fairmint.com/companies_onboarded_count` | `count` | point | none | Real companies created on Fairmint up to the cutoff, test and internal accounts excluded. Never decreases |
| `fairmint.com/cap_tables_count` | `count` | point | none | Companies onboarded whose cap table is minted, at the cutoff. Never decreases |
| `fairmint.com/tokenized_securities_count` | `count` | point | none | Tokenized securities Fairmint administers, each counted from its public launch date |
| `fairmint.com/canton_transactions_submitted` | `count` | flow | none | Distinct transactions submitted by Fairmint's participants and accepted, with record time in the period; repairs and rejected commands excluded. |
| `fairmint.com/canton_traffic_charged` | `bytes` | flow | none | Traffic charged for the updates Fairmint's participants submitted, with record time in the period: the sum of each submission's `paidTrafficCost` (Ledger API), free base rate included; repairs and rejected commands excluded. |
| `fairmint.com/canton_coin_spent_on_traffic` | `cc` | flow | none | Single `MemberTraffic` purchases with record time in the period; merges excluded. |
| `fairmint.com/canton_app_rewards_redeemed` | `cc` | flow | none | Fairmint's app rewards redeemed in transfers with record time in the period, counted when redeemed. |

The `canton_*` flows are released every day for the UTC day just ended, `[D, D+1)`. While
Fairmint's Canton data does not yet cover the whole day, that day's snapshot waits: it is published
late, and its period is still `[D, D+1)`. Only a freeze holds a flow: the release after it is one
period spanning every day since the last release, so the periods of each series are contiguous and
add up ([SPEC 4.4](../../spec/SPEC.md#44-flows)). Fairmint's methodology file fixes each key's rule and its
`series_start`, and is served at `/methodology/<name>` on its feed.
