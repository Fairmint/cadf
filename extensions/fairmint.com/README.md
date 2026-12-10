# fairmint.com

Extension metrics of Fairmint's feed (`fairmint-equity`, published in the `equity/0.1` profile). Each
is a figure about Fairmint itself and contains no customer data. Items carry `trust` `declared`: the
numbers come from Fairmint's own records, and each is published daily, exact. See the
[registry rules](../README.md).

| Key | Unit | Kind | Dimensions | Definition |
| --- | --- | --- | --- | --- |
| `fairmint.com/companies_onboarded_count` | `count` | point | none | Real companies created on Fairmint up to the cutoff, test and internal accounts excluded. Never decreases |
| `fairmint.com/cap_tables_count` | `count` | point | none | Companies onboarded whose cap table is minted, at the cutoff. Never decreases |
| `fairmint.com/tokenized_securities_count` | `count` | point | none | Tokenized securities Fairmint administers, each counted from its public launch date |
| `fairmint.com/canton_transactions_submitted_count` | `count` | flow | none | Canton transactions Fairmint's participants submitted that the ledger accepted, by record time, for the snapshot's own UTC day |
| `fairmint.com/canton_traffic_bytes` | `bytes` | flow | none | Synchronizer traffic Fairmint's participants consumed beyond the free base rate: the day's change of each participant's sequencer traffic counter, summed |
| `fairmint.com/canton_traffic_cc_spent` | `cc` | flow | none | Canton Coin spent on traffic purchases for Fairmint's participants (merges excluded), by record time, for the snapshot's own day |
| `fairmint.com/canton_app_rewards_cc` | `cc` | flow | none | App rewards Fairmint's featured app parties earned, by the record time of the redeeming transfer: a coupon counts on the day it is redeemed, not the day it was earned |

The four `canton_*` keys are flows. An item's `period_start` and `period_end` span the snapshot's own
UTC day; the release after a hold covers every day since the previous release's period
([SPEC 4.2](../../spec/SPEC.md#42-held-values)), and its definition's "day" means
that period. They are published once every participant's ledger data is ingested past that day's
end. Fairmint's methodology file fixes each key's rule and is
served at `/methodology/<name>` on its feed.
