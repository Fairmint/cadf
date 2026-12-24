# fairmint.com

Extension metrics of Fairmint's feed (`fairmint`, published in the `equity-aggregate/0.1` profile). Each is a
figure about Fairmint itself, from Fairmint's own records, and contains no customer data. See the
[registry rules](../README.md).

| Key | Unit | Kind | Dimensions | Definition |
| --- | --- | --- | --- | --- |
| `fairmint.com/companies_onboarded_count` | `count` | point | none | Real companies created on Fairmint up to `value_as_of`, test and internal accounts excluded |
| `fairmint.com/cap_tables_count` | `count` | point | none | Companies onboarded whose cap table is minted, at `value_as_of` |
| `fairmint.com/tokenized_securities_count` | `count` | point | none | Tokenized securities Fairmint administers, each counted from its public launch date |
| `fairmint.com/canton_transactions_submitted` | `count` | flow | none | Distinct transactions submitted by Fairmint's participants and accepted, with record time in the period; repairs and rejected commands excluded. |
| `fairmint.com/canton_traffic_charged` | `bytes` | flow | none | Traffic charged for the updates Fairmint's participants submitted, with record time in the period: the sum of each submission's `paidTrafficCost` (Ledger API), free base rate included; repairs and rejected commands excluded. |
| `fairmint.com/canton_coin_spent_on_traffic` | `cc` | flow | none | Single `MemberTraffic` purchases with record time in the period; merges excluded. |
| `fairmint.com/canton_app_rewards_redeemed` | `cc` | flow | none | Fairmint's app rewards redeemed in transfers with record time in the period, counted when redeemed. |

Fairmint's methodology file, served at `/methodology/<name>` on its feed, gives each key its release
rule.
