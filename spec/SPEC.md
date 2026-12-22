# Canton Asset Data Feed (CADF) 0.3

Status: **draft**. Version 0.x may change incompatibly between minor
versions. 1.0 freezes the envelope. Text revised 2026-12-22:
[Changes to the standard](#17-changes-to-the-standard).

A CADF feed is a set of signed metric observations that one publisher (a
Canton party) serves over HTTPS. Each daily snapshot of a feed is committed
on Canton as the Merkle root of its items, so a reader can check any item
it holds against an onchain declaration. Each declaration also commits an
append-only log of every snapshot root of the feed, so one active
declaration confirms the feed's whole history.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Conventions

- **No JSON numbers.** No CADF document (item, feed page, discovery,
  archive, log, methodology, profile) contains a JSON number. Quantities,
  counts, indexes and parameters are **decimal strings**: an optional `-`,
  digits with no leading zero, and an optional fraction with no trailing
  zero, no exponent and no `+` (`^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$`).
  `1600000000`, `0.3` and `-12.5` are valid; `1e9`, `0.30` and `+1` are
  not. Booleans and `null` are allowed.
- **Canonical JSON** is RFC 8785 (JCS). Since there are no numbers, JCS here
  means: object members sorted by the UTF-16 code units of their names, no
  whitespace, and strings escaped as RFC 8785 section 3.2.2.2 says. Input
  MUST be I-JSON: no duplicate member names, no unpaired surrogates. A
  verifier MUST reject a document with a duplicate member name.
- **Hashes and salts** are 32 bytes written as 64 lowercase hex characters.
  SHA-256 is the only hash.
- **Signatures and public keys** are standard base64 with padding
  (RFC 4648 section 4), in canonical form (RFC 4648 section 3.5): unused
  padding bits are zero. A verifier MUST reject any other encoding, so each
  signature and key has exactly one valid text.
- **Patterns** in this text and in the schemas are ECMA-262 regular
  expressions, as JSON Schema has them, and describe the whole string: `$`
  matches only at its end. In some languages `$` also matches before a final
  newline (Python's `re`, for one), so an implementation there uses the form
  that does not, and rejects `12\n` as a decimal string.
- **Times** are RFC 3339 UTC with a `Z` suffix (`2026-12-31T23:59:59Z`).
  **Dates** are `YYYY-MM-DD` in UTC.

## 2. Model

| Term | Meaning |
| --- | --- |
| Publisher | The Canton party that signs declarations and runs the feed |
| Feed | One stream of items, identified by `feed_id` (`^[a-z0-9][a-z0-9._-]{0,127}$`, no colon) |
| Item | One immutable observation of one metric at one time: a point (a level at the snapshot's cutoff) or a flow (an amount over a period), section 3.3 |
| Snapshot | The items of one feed for one UTC day and one revision, committed by one declaration |
| Declaration | The `CadfDeclaration` contract that commits a snapshot's Merkle root on Canton, and the feed's log as of that snapshot |
| Log | The feed's history log: an RFC 6962 tree over one entry per declaration, in creation order (section 5.7) |
| Head | A feed's newest declaration, its only active one: its log commits to every earlier one (section 6) |
| Profile | A versioned vocabulary of metric keys for one asset class (`equity/0.1`) |
| Methodology | The publisher's versioned configuration: which metrics it publishes, from what, under which release rules. Its hash is in every declaration and item |

A profile declares metric keys. The format and this library never
hardcode a metric: a publisher picks metrics from profiles, or uses a
DNS-prefixed extension key such as `example.com/ledger_transactions_submitted`
(section 3.2), in its methodology.

## 3. Items

An item as served:

| Member | Required | Meaning |
| --- | --- | --- |
| `item_id` | yes | Unique, immutable id (section 3.1). Consumers dedupe on it |
| `feed_id` | yes | The feed |
| `profile` | yes | Profile and version, for example `equity/0.1` |
| `asset` | yes | `id_scheme` (`cip0056-instrument`, `registry-scoped`, `isin`, `cusip`) and `id` (section 3.4), `asset_class`, optional `name`, `symbol` |
| `metric` | yes | Metric key: `<profile>/<name>` for a profile key, or `<dns-name>/<name>` for an extension key (section 3.2) |
| `value` | yes | Decimal string |
| `unit` | yes | Unit from the profile (`count`, `usd`, `shares`, ...), or from the methodology for an extension key |
| `as_of` | yes | The instant the snapshot describes, the same for points and flows. A daily snapshot for day D uses `D T23:59:59Z`: the state at the end of D (the cutoff is the start of D+1, exclusive). For a flow, the period says what the value covers |
| `period_start`, `period_end` | flows only | The period `[period_start, period_end)` the value covers, on the UTC-midnight grid (section 3.3). Present on every flow item and on no point item |
| `dimensions` | yes | Profile-defined breakdown, string to string; `{}` for none |
| `trust` | yes | `declared` (the publisher's own records), `recomputed` (anyone can recompute from public data) or `proven` (carries a proof) |
| `release` | yes | When the value was released (section 4) |
| `privacy` | yes | `visibility` (`public` or `restricted`), `aggregation` (`publisher`, `asset` or `record`), `suppression` (the release rule applied, section 4.3) |
| `evidence` | yes | `methodology` (URL), `methodology_sha256`, optional ledger coordinates (`record_time`, `migration_id` as a decimal string, `update_id`, `package_ids`), and `anchor` (section 6) |
| `source` | no | `provider` and `license` when the publisher is not the origin of the data |
| `replaces` | no | On a correction, the `item_id` it corrects (section 8) |
| `signature` | yes | `key_id`, `alg` (`ed25519` or `ml-dsa-65`), `sig` (section 7) |

Unknown members make an item invalid in 0.x. The JSON Schema is
[`schema/item.schema.json`](schema/item.schema.json); `$defs/served` is the
served form (anchored and signed).

### 3.1 Item ids

```text
<feed_id>:<metric>:<dims>:<date>[:r<revision>]
```

- `<dims>` is `all` when `dimensions` is empty, otherwise the `key=value`
  pairs sorted by key and joined by `,`. Dimension keys and values match
  `^[a-z0-9][a-z0-9_.-]*$`.
- `<date>` is the snapshot date (the UTC date of `as_of`).
- `:r<revision>` is present only for revision 2 or higher, that is on a
  correction. Revision 1 has no suffix and `:r1` is invalid.

The id date is the snapshot date for points and flows alike, never a period
boundary. A held flow (section 4.4) repeats its period under a new id each
day, so a reader identifies a flow amount by its series and period, not by
its id (section 9.6).

Example: `example-equity:equity/valuation_usd:all:2026-12-31`, corrected as
`example-equity:equity/valuation_usd:all:2026-12-31:r2`.

Consumers SHOULD treat `item_id` as opaque; the grammar only guarantees
uniqueness. A publisher MUST NOT serve two different items with the same id.

A **series** is the items of one feed with one `metric` and the same
`dimensions`. The id does not hold the asset, so the asset does not tell two
series of a feed apart (section 3.4).

### 3.2 Metric keys and extensions

A metric key is `<namespace>/<name>`. `<name>` matches `^[a-z0-9][a-z0-9_]*$`.
The namespace says what kind of key it is:

- A **profile key** has a profile name as its namespace (`equity/holders_count`).
  A profile name is one label, `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`, with
  no dot. Its meaning, unit, kind and dimensions are those the profile
  declares (section 11), and only keys the profile declares are valid. The
  methodology entry that publishes it restates its unit and kind.
- An **extension key** has a DNS name as its namespace
  (`example.com/cap_tables_count`): two or more labels as above, joined by
  dots, the last starting with a letter. A publisher uses only a DNS name it
  controls, or one whose owner allows it. Extension keys need no approval;
  a publisher SHOULD register them under `extensions/<dns-name>/` of the
  standard's repository, as its `CONTRIBUTING.md` describes.

Any other namespace makes the key invalid: `example/x` (no profile named
`example`), `Example.com/x`, `example..com/x`, `-example.com/x` and
`example.com/X` are all rejected.

An extension item is a normal item. It names, in `profile`, the profile of
the feed it is published in (a profile the feed lists in discovery and the
declaration lists in `profiles`), and its `asset.asset_class` is that
profile's class. That profile's **vocabulary** (keys, units, kinds,
dimensions) does not apply to it: its definition, unit, kind (`kind`,
section 3.3) and dimensions are the ones the methodology entry that
publishes it states, and the methodology hash fixes them. That profile's
**disclosure rules** apply in full: in a public aggregate profile an
extension item is `public`, aggregated at the `publisher` level, carries a
release rule, and never carries a company, register, holder or position
identifier.

A consumer that does not know an extension key MAY ignore its items. An
extension used by two publishers, or requested by a consumer, is proposed
for a profile as a new profile key; the extension key keeps its meaning.

### 3.3 Points and flows

Every metric has a **kind**, `point` or `flow`. The methodology entry that
publishes the metric states it (`kind`, section 10), and the methodology
hash fixes it. For a profile key it MUST equal the kind the profile declares
(section 11). The extension registry (`extensions/` of the standard's
repository) also lists a kind for each key; it is informative, and a
validator reads the kind from the methodology.

A series keeps its kind and its unit: every methodology version of a feed
that lists a metric key (with the same dimensions) MUST give it the kind and
unit the earlier versions gave it. A different kind or unit is a new key, and
the old key is retired. A validator checks it across consecutive snapshots.

- A **point** is a level at the snapshot's cutoff, such as the holders of
  record at the end of the day. A point item MUST NOT carry `period_start`
  or `period_end`. Points are never added: the sum of two days' points
  measures nothing.
- A **flow** is an amount over a period, such as the shares issued during
  it. A flow item MUST carry both `period_start` and `period_end`, and its
  value covers `[period_start, period_end)`: the start included, the end
  excluded. Flows are additive: the amounts of two adjacent periods add up
  to the amount of their union.

**Period grid.** Both boundaries of a period MUST be exactly
`YYYY-MM-DDT00:00:00Z` (UTC midnight, no fraction), and `period_start` MUST
be before `period_end`. The daily period of day D is
`[D T00:00:00Z, D+1 T00:00:00Z)`. A period may cover several days. CADF 0.x
has no grid finer than one day. Items are signed over their canonical JSON,
so the same period always has the same text.

**Cutoff.** A snapshot for day D has `as_of` `D T23:59:59Z` and its cutoff is
`D+1 T00:00:00Z`, exclusive. A flow item's `period_end` MUST NOT be after its
snapshot's cutoff, and its `period_start` MUST NOT be before its methodology
entry's `series_start` at `T00:00:00Z`. Its `release.value_as_of` is the last
day the period covers: the date of `period_end` minus one day.

**Cadence.** CADF 0.x has at most one snapshot per feed and UTC day: an
item id and an archive name a date, never a time, and another snapshot of
the same date is a correction (section 8). A day MAY have no snapshot. The
log lists the dates that have one, and two snapshots are consecutive when
the log has none between them, however many days apart they are. A rule that
releases on certain days (`quarter_start`, section 4.3) releases nothing for
a day that has no snapshot.

**Edges.** A flow's value MUST be the amount for exactly its period, so that
the values of adjacent periods add up to the value of their union. For this
reason a flow is never rounded (section 4.3). When the
source sees a boundary only approximately (for example a counter read every
hour), the methodology entry's `description` MUST state the edge rule, and
the rule MUST measure each boundary the same way whether it ends one period
or starts the next, so the values still add up.

### 3.4 Asset ids

`asset.id_scheme` says how `asset.id` is read. The four schemes are all that
CADF 0.3 has; the schema refuses any other. The schema accepts any text of 1
to 1,024 characters as the id, so the forms below are recommendations: a
validator MAY warn about an id of another form, and MUST NOT fail it.

| `id_scheme` | `id` SHOULD be |
| --- | --- |
| `isin` | The ISIN (ISO 6166): 12 characters, upper case, check digit included, no spaces |
| `cusip` | The CUSIP: 9 characters, upper case, check digit included, no spaces |
| `registry-scoped` | `<prefix>:<local id>`: a prefix the publisher chooses, such as its name or a DNS name it controls, then the id in its own register. It is unique only among that publisher's ids: a consumer joins on the publisher and the id, never on the id alone |
| `cip0056-instrument` | The CIP-0056 instrument, which an admin party and an instrument id identify together. How the two are written as one text is not fixed yet; a proposal will fix it. Until then a reader MUST treat the id as opaque: it compares the whole text, and never splits it |

An id of another standard uses `registry-scoped` with the standard's name as
the prefix (`figi:<FIGI>`, `lei:<LEI>`) until the standard has a scheme.

**Many assets.** A feed that publishes one metric for several assets needs
several series, and the asset alone does not make one (section 3.1). A
publisher either serves one feed per asset under one base URL (section 9),
which SHOULD be the choice when each asset stands on its own, or tells the
assets apart by a dimension, when they are parts of one whole. A dimension
value is lowercase (section 3.1), so it is a short name for the asset and not
its ISIN. Neither changes what a profile allows: a public aggregate profile
refuses an asset that names one security (section 11).

## 4. Release and held values

Every snapshot carries one item for every metric that has been released at
least once and that its methodology still lists, points and flows alike. A
metric appears from its first release on; before that it is absent, not
zero. Sections 4.2, 4.3 and 4.5 state the rules
for points; sections 4.3 and 4.4 state them for flows.

### 4.1 The `release` block

```json
"release": {
  "schedule": "quarter_start",
  "value_as_of": "2026-12-31",
  "released_at": "2027-01-01T00:31:10Z",
  "next_release_not_before": "2027-04-01"
}
```

| Member | Meaning |
| --- | --- |
| `schedule` | The rule's schedule (section 4.3) |
| `value_as_of` | The date whose data the value was taken from. Equal to the snapshot date, or earlier with `lag_days` or when held. For a flow, the last day its period covers (section 3.3) |
| `released_at` | When the publisher released this value (its release decision; earlier than the anchor's `record_time`) |
| `next_release_not_before` | The earliest UTC date on which the snapshot of the next scheduled release may be published, or `null` while the metric is frozen |

`next_release_not_before` follows from the schedule and the item's own
snapshot date D alone. Let N be the first date after D whose snapshot the
schedule releases on. The snapshot for N is published on the day after it at
the earliest, so the member is **N plus one day**:

| `schedule` | D | N | `next_release_not_before` |
| --- | --- | --- | --- |
| `daily` | 2026-12-31 | 2027-01-01 | 2027-01-02 |
| `quarter_start` | 2026-12-30 | 2026-12-31 | 2027-01-01 |
| `quarter_start` | 2026-12-31 | 2027-03-31 | 2027-04-01 |

A release and a hold use the same formula. So does a correction, with the
date it corrects: the correction of an item of 2026-12-31 under `daily`,
released on 2027-01-05, still carries 2027-01-02
(`vectors/correction.json`). The date announces no value and no
change, and another release can wait longer, for example after a freeze.
Nor does it promise that nothing comes before it: a correction may be
published on any day, and a later methodology may change the schedule. A
reader keeps polling (section 9.2).

### 4.2 Held values

This section is about points. Flows are held as section 4.4 says.

A point that was released before is **held** on a snapshot when, and only
when, one of these applies:

- the schedule does not release on this snapshot;
- the metric is frozen;
- there is no value to release: the value for the value date (D minus
  `lag_days`) could not be computed, or the rule needs each contributor's
  value (section 4.5) and the source gave its value without a list of
  contributors. An empty list is an answer: no contributor has a value.

On every other snapshot the item is a **release**. The third case is the
exception: the reference publisher waits, and does not publish the snapshot
until every source has given a value. It does not wait for a missing list of
contributors: the point is held. On a release `value_as_of` is the value
date, even when a rule part (for example `never_decrease`) kept the
published number unchanged. This keeps `value_as_of` from revealing that a
rule fired.

A held point **repeats** `value`, `release.value_as_of` and
`release.released_at` of the series' last release, as they stand when it is
published: the latest revision of that release whose declaration's
`record_time` is not after the held item's own (section 8). So a hold
published before a correction keeps the earlier value and is not changed
afterwards, and one published after it repeats the corrected value. A
release recorded only after a hold is not one the hold can repeat. A
publisher therefore records its snapshots in the order of their dates, and
a snapshot it has decided before it records a later correction. The
item's other members are this snapshot's, as for any item. A flat line with
an old `value_as_of` therefore means "not released since", never "no
change".

There is no item before the first release. A methodology entry of a point
MAY set `series_start`: the point is not computed, and so not released, for
a value date before it.

### 4.3 Rule names in `privacy.suppression`

`privacy.suppression` lists the rule parts that applied to the metric, in
the order of the table below, joined by a semicolon and one space. A part with
a parameter is written `name-param`, with the parameter as a decimal. A part
that is off is omitted (and `lag_days-0` is never written).

| Part | Written | Effect |
| --- | --- | --- |
| schedule | `daily` or `quarter_start` | When a release is allowed: every snapshot, or only the snapshot for a quarter's last day |
| lag | `lag_days-N` | The value is for the day N days before the snapshot date |
| rounding | `round_down-S` | Points only, invalid on a flow. The value is rounded down to a multiple of S. On a flow, rounded periods would no longer add up to their union (section 3.3) |
| monotone | `never_decrease` | Points only, invalid on a flow. A lower value keeps the last published one |
| holdout | `large_change_holdout` | Points only, invalid on a flow. A contributor whose change exceeds a threshold keeps counting at its previous value unless it is disclosed. Its `threshold_by` MUST name a point |
| concentration | `max_share-F` | Points only, invalid on a flow. A contributor above share F of the total is held out the same way |
| minimum | `min_contributors-N` | On a point, a value moves only once changes from at least N distinct contributors have built up. On a flow, a gate on the whole item: the period is released only when at least N distinct contributors have a non-zero amount in it |
| freeze | `freeze` | An operator holds the metric at its last released value |

Section 4.5 states how the parts of a point apply and in which order.
`daily` and `quarter_start` are the only schedules of 0.3.

Example: `quarter_start; round_down-100000000; never_decrease; large_change_holdout; max_share-0.3`.
The exact parameters (thresholds per step, exemptions) are in the
methodology, whose hash every item carries.

### 4.4 Flows

For a flow series (one metric and its dimensions) on the snapshot for day D:

- V is the **value date**, D minus `lag_days`, and E is `V+1 T00:00:00Z`,
  the end of day V.
- P is the `period_end` of the series' last released period, or
  `series_start T00:00:00Z` before its first release. A methodology entry of
  a flow MUST set `series_start`.

**Release.** When the rule releases on this snapshot and E is after P, the
item covers `[P, E)`. Its value is the amount over that period. Its
`release.value_as_of` is V and its `release.released_at` is the time of this
release, which is not before the previous release's. Each release therefore
starts where the previous one ended: a series' periods are contiguous, with
no gap and no overlap, also across methodology versions. A flow's
`series_start` MUST NOT change once the series is released: a later
methodology version keeps it.

**Hold.** The item is held when, and only when, one of these applies:

- the schedule does not release on this snapshot;
- the metric is frozen;
- a gate failed (`min_contributors`);
- E is not after P (for example after a new methodology version raised
  `lag_days`).

In every other case the item MUST be a release. A publisher that cannot yet
compute the amount for the period it would release does not publish the
snapshot until it can; it never holds the flow instead.

A held item repeats `value`, `period_start`, `period_end`,
`release.value_as_of` and `release.released_at` of the series' last released
period, as they stand when it is published: the latest revision of that
period's release whose declaration's `record_time` is not after the held
item's own (section 8). Its other members are this snapshot's, as for any
item. A held flow therefore means "not released since", never "no
activity", and its next release covers the whole time since the last one.

There is no flow item before the first release, in particular while V is
before `series_start`.

The rule parts apply to a flow as section 4.3 says. A flow's methodology
entry MUST NOT set `round_down`, `never_decrease`, `large_change_holdout` or
`max_share`: rounding would break additivity (section 3.3), and the others
are defined on levels, so on a flow their effect would depend on the length
of the period.

**Disclosure.** A hold is visible from the period: a held flow repeats an
old period. A methodology that must not reveal that a gate held a value
SHOULD use a coarse schedule (`quarter_start`), under which each period
covers enough activity that a gate rarely holds it.

### 4.5 Applying the rule parts to a point

What one point publishes on the snapshot for day D, from its **true value**
(what the source computed for the value date V, D minus `lag_days`) and its
rule. The methodology hash commits to the rule's parameters; this section
says what they do. The arithmetic is exact: nothing is rounded but in step 6.
`vectors/rules.json` has cases for these steps.

The **last release** is the series' newest release on a date before D, in its
latest revision when D's snapshot, or the correction of D, is decided. A
correction made afterwards does not change what was decided. A release keeps, besides its value, the
**counted value** of each contributor: what that contributor added to the
published total. These are restricted data and are never published.

1. **Release or hold.** The point is held (section 4.2) when it is frozen,
   when the schedule does not release on D, when it has no true value, or
   when one of `large_change_holdout`, `max_share` and `min_contributors` is
   on and the source gave no list of contributors (an empty list is one). It
   is absent instead when it was never released. Otherwise it is released with `value_as_of` V, and the
   steps below give its value.
2. **Contributors.** When none of those three parts is on, the total is the
   true value: go to step 6. Otherwise take every contributor the source
   gave, each once, and every contributor of the last release's counted
   values. For contributor i:
   - `v[i]` is its value now, 0 when the source no longer gives it;
   - `c[i]` is its counted value in the last release, 0 when it has none;
   - `n[i]`, the value to count now, starts as `v[i]`;
   - it is **exempt** when the source gives its disclosure (`public` or
     `agreed`) and `large_change_holdout.exempt` lists that disclosure. When
     `large_change_holdout` is off, no contributor is exempt.
3. **`large_change_holdout`.** Choose the threshold T from `steps`:
   - `threshold_by` is `null`: the first step's `threshold`;
   - otherwise let W be the true value of the metric `threshold_by` names, in
     the same snapshot. T is the `threshold` of the last step whose
     `at_least` is not more than W, and of the first step when there is none;
   - W is not known: the smallest `threshold` of any step.

   For each contributor that is not exempt, when `v[i] - c[i] > T`, set
   `n[i] = c[i]`: this part **holds out** the contributor. The change is
   signed and the comparison is strict: a rise of exactly T counts, and a
   fall counts whatever its size.
4. **`max_share` F.** Repeat: let S be the sum of all `n[i]`, and stop when S
   is 0 or less. Take every contributor that is not exempt with
   `n[i] != c[i]` and `n[i] > F * S`, and stop when there is none. Set
   `n[i] = c[i]` for all of them: this part holds them out. Then repeat.
5. **`min_contributors` N.** When fewer than N contributors have
   `n[i] != c[i]`, nothing moves: the item is a release with the last
   release's value, the last release's counted values are kept, no
   contributor counts as held out, and steps 6 and 7 do not run. A point
   that was never released stays absent.
6. **Sum and `round_down` S.** The total is the sum of all `n[i]`, or the
   true value when step 2 came straight here. With `round_down`, it becomes
   the largest multiple of S that is not more than it, so -12.5 becomes -20
   when S is 10.
7. **`never_decrease`.** When the result is less than the last release's
   value, the last release's value is published instead.

Unless step 5 kept the last release's, the counted values of this release
are the `n[i]`, whatever steps 6 and 7 did; a contributor for which both `v[i]` and `n[i]` are 0 is dropped. A
release under a rule with none of the three parts of step 2 keeps no counted
values, even when the source gave contributors, so every `c[i]` of the next
release is 0. The
publisher also keeps which part held out each contributor that step 3 or 4
held out. A held item has the counted values of the last release, and holds
out no one.

What follows from these steps:

- On a first release every `c[i]` is 0. A holdout then leaves out every
  contributor above T that is not exempt, and `max_share` can leave out all
  of them, one round after another, and publish 0.
- A contributor whose value did not change is never held out, so it can stay
  above the share F.
- A contributor the source no longer gives has the value 0 (step 2), which is
  a change like any other. When its counted value was positive that is a
  fall, which no part holds out; when it was negative it is a rise, which step
  3 can hold out. A departure that is not held out shows in the total unless
  `min_contributors` stops the release, which keeps the contributor's counted
  value, or `never_decrease` keeps the last value.
- A correction of D applies the same steps, with the last release before D.

A `large_change_holdout` also has these limits, which the reference publisher
checks before it runs a methodology: the first step's `at_least` is `0`, each
step's `at_least` is more than the one before, and `threshold_by`, when it is
not null, names a point that the methodology lists once, with no dimensions.

## 5. Commitment

### 5.1 Hashed form

The **hashed form** of an item is the item without `evidence.anchor` and
without `signature`. Its **hashed bytes** are the UTF-8 bytes of its
canonical JSON. A publisher MUST store these exact bytes and never re-render
an item from live data.

### 5.2 Leaves

```text
leaf_hash    = SHA-256( 0x00 || salt || hashed_bytes )
padding_leaf = SHA-256( 0x00 || salt )
```

- `salt` is 32 bytes from a CSPRNG, fresh and independent for every leaf,
  revealed only with its item (`evidence.anchor.leaf_salt`).
- 0x00 and 0x01 are the RFC 6962 domain-separation prefixes for leaves and
  interior nodes, so a leaf can never be read as a node.
- A **padding leaf** has empty item bytes. A publisher for whom the item
  count is sensitive MAY pad a tree with padding leaves. Hashed bytes are
  never empty (they start with `{`), so a padding leaf cannot be confused
  with an item.

### 5.3 Leaf order

Item leaves are ordered by `item_id`, ascending by the bytes of its UTF-8
encoding. Padding leaves follow all item leaves. `leaf_index` counts from 0.

### 5.4 Tree

The tree is the RFC 6962 (RFC 9162 section 2.1.1) Merkle tree hash over the
leaf hashes, with interior nodes:

```text
node = SHA-256( 0x01 || left || right )
```

For a list of n leaves:

- n = 0: the root is SHA-256 of the empty string (a snapshot MUST have at
  least one item, so this only appears in test vectors);
- n = 1: the root is the leaf hash;
- n > 1: let k be the largest power of two **strictly smaller** than n;
  the root is `node(root(leaves[0:k]), root(leaves[k:n]))`.

**Odd leaves are never duplicated.** A tree of 3 leaves is
`node(node(L0, L1), L2)`, not `node(node(L0, L1), node(L2, L2))`.

### 5.5 Inclusion paths

An inclusion path is the RFC 6962 audit path, listed **from the leaf up to
the root**. Each step is `{ "hash": <sibling>, "side": "left" | "right" }`,
where `side` is where the sibling sits: `right` means
`parent = node(current, sibling)`, `left` means `parent = node(sibling, current)`.

A verifier folds the path from the recomputed leaf hash and compares the
result with the root. It MUST also check that the number of steps and their
sides are those RFC 6962 gives for `leaf_index` in a tree of `tree_size`
leaves, so a path cannot be replayed for another position.

### 5.6 Modes

- **Root mode**: the declaration carries the root only. Items travel
  off-ledger.
- **Full mode**: the declaration also carries one entry per leaf, in leaf
  order: the salt in hex, a colon, and the hashed bytes as text
  (`<salt>:<canonical item>`; a padding leaf is `<salt>:`). Every observer
  of the contract can then recompute the root from the contract alone.

### 5.7 History log

Every feed has one log (section 6, History). It holds one entry
per declaration the publisher creates for the feed, in creation order:
every snapshot revision, corrections included. An observer change
(section 6, Observer changes) adds no entry: it copies a declaration, log
included, and a log rebuilt from Canton skips the copy. The entry of the
declaration at `log_index` i is leaf i. A log has at least one entry.

```text
entry_bytes = UTF-8 of canonical_json({ "as_of": <as_of>, "feed_id": <feed_id>,
                                        "merkle_root": <root>, "revision": <revision> })
log_leaf    = SHA-256( 0x00 || entry_bytes )
```

`as_of` and `feed_id` are the snapshot's, `merkle_root` is its root
(section 5.4), and `revision` is the snapshot revision as a decimal string
(`"1"` for the first). The entry has no salt: every member is already
public in the archive, and a snapshot root reveals nothing of its items.
Binding the date and revision stops a rebuilt log from moving a root to
another day or revision.

- **Tree.** The log root over `size` entries is the tree of section 5.4 over
  their leaf hashes: same node hash, same split, odd leaves never
  duplicated.
- **Inclusion path.** An entry's path to a log root has the form of section
  5.5. A verifier checks its shape against `log_index` and the log size.
- **Consistency proof.** The proof that the log of size m is a prefix of the
  log of size n (1 <= m <= n) is the RFC 9162 section 2.1.4 proof (RFC 6962
  section 2.1.2), written as a JSON array of hashes in the order RFC 9162
  gives, with no sides. For m = n it is empty. m = 0 is invalid.

A publisher computes the proof `PROOF(m, D[n])` of RFC 9162 section
2.1.4.1, where `D[n]` is the first n leaf hashes, `D[a:b]` the leaf hashes
from a (included) to b (excluded), and `MTH` the root of section 5.4:

```text
PROOF(m, D[n])            = SUBPROOF(m, D[n], true)
SUBPROOF(m, D[m], true)   = []
SUBPROOF(m, D[m], false)  = [ MTH(D[m]) ]
for m < n, k = the largest power of two strictly smaller than n:
  m <= k: SUBPROOF(m, D[0:k], b) followed by MTH(D[k:n])
  m >  k: SUBPROOF(m - k, D[k:n], false) followed by MTH(D[0:k])
```

A verifier holding `first` (the root at size m) and `second` (the root at
size n) checks `proof` with the algorithm of RFC 9162 section 2.1.4.2, where
`node` is section 5.4's and `>>=` shifts right by one bit:

```text
1. Reject unless 1 <= m <= n, and unless first, second and every proof
   element are 64 lowercase hexadecimal characters (section 1). If m = n:
   accept iff proof is empty and first = second. If proof is empty: reject.
2. path = proof, with first prepended when m is a power of two.
3. fn = m - 1, sn = n - 1. While fn is odd: fn >>= 1, sn >>= 1.
4. fr = sr = path[0].
5. For each c in path[1:]:
     if sn = 0: reject.
     if fn is odd or fn = sn:
       fr = node(c, fr); sr = node(c, sr)
       if fn is even: while fn is even and fn != 0: fn >>= 1, sn >>= 1
     else:
       sr = node(sr, c)
     fn >>= 1, sn >>= 1
6. Accept iff fr = first, sr = second and sn = 0.
```

## 6. Declaration and anchor

A snapshot is committed by one `CadfDeclaration` contract with the
publisher as signatory:

| Field | Value |
| --- | --- |
| `publisher` | The publisher party |
| `observers` | Optional observer parties |
| `feedId` | `feed_id` |
| `asOf` | The snapshot's `as_of` |
| `specVersion`, `profiles` | For example `0.3` and `["equity/0.1"]` |
| `methodologyHash` | `methodology_sha256` |
| `mode` | `Root` or `Full` |
| `merkleRoot` | The root |
| `items` | Full mode: the entries of section 5.6. Root mode: empty |
| `signingKeyId` | The key that signs the items |
| `revision` | The snapshot's revision (section 8), from 1; 1 exactly when `supersedes` is none |
| `supersedes` | The contract id of the declaration this one corrects, or none |
| `history` | `size` (log entries, this declaration's included), `root` (the log root, section 5.7) and `previous` (the contract id of the declaration this one advanced from, none for the feed's first; an observer change keeps it) |

A declaration is entry `size - 1` of its own log, the last one: its
`log_index` is `size - 1`.

The template is `Cadf.Declaration:CadfDeclaration` in the Daml package
`cadf-declaration`; section 15 lists the released version, and a
validator accepts only released package ids. It has four choices:
`CadfDeclaration_Check` (nonconsuming), with which any party can confirm a
declaration on the ledger through explicit disclosure;
`CadfDeclaration_Advance` (consuming), which archives the declaration and
creates the next one from the fields that change; and
`CadfDeclaration_AddObservers` and `CadfDeclaration_RemoveObservers`
(consuming), which replace a declaration by a copy with observers added or
removed. A publisher creates and exercises under 0.6.0.

The command that creates a declaration, directly or through a choice,
MUST have a command id deterministic for (feed, date, revision), so a
retried submission cannot create a second declaration; an observer change's
command id is deterministic for the declaration it replaces and the step. The reference
library uses `cadf-<feed_id>-<date>-r<revision>`.

**History.** Every anchored snapshot MUST stay confirmable on Canton for the
life of the feed: the feed's head carries a log that contains its entry.
Every declaration carries `history`. The feed's first declaration is
created directly, with size 1 and no `previous`; the ledger refuses a
declaration whose log has more than one entry and no `previous`, or one
entry and a `previous` (it cannot refuse a second start of size 1; see
section 16). Every later one is created by exercising
`CadfDeclaration_Advance` on the head with the new snapshot's fields and
log root. The choice copies the head's publisher, feed and observers, and
sets the log to the head's with one entry more (section 5.7) and
`previous` to the head. The advance archives the head in the same
transaction. A feed MUST have exactly one active declaration, its head:
every earlier declaration is archived by the choice that follows it.

Each log MUST extend the one before it. A declaration MUST NOT be followed
twice, and a publisher MUST NOT create a declaration other than the feed's
first except by advancing the head (or by an observer change of it,
below): two declarations that follow one log are a fork, which a validator
fails. The ledger checks the link, the publisher, the feed, the size and
the observers, and lets one transaction only archive the head; it does not
check the log root, which validators rebuild (section 12), and cannot stop
the publisher, its sole signatory, from creating a declaration directly.

**Observer changes.** An exercise shows its created contracts, items
included, to the observers of the exercised declaration, so a declaration
keeps its predecessor's observers, and observers change only through
`CadfDeclaration_RemoveObservers` or `CadfDeclaration_AddObservers` on the
head, which archive it and create a copy with the observers changed, every
other field unchanged, `history` included. Removal and addition are
separate choices, so a removal shows the dropped observer only the
remaining observers. A publisher that drops one observer and adds another
first removes, then adds in a later transaction, both before the next
declaration: the
dropped observer sees the removal and nothing after it, not who joins and
no later declaration. It loses automatic visibility, not always the
means to confirm: while the active head's created-event blob is served
(always in root mode; in full mode only when all its items are public,
section 9.4), it confirms a snapshot through that head, whose log
commits to every snapshot, by explicit disclosure like any party
(section 15). Otherwise it relies on what it recorded. Either way what
it recorded matters: only an earlier root it kept shows that a later log
did not drop or change a snapshot it was shown (below). The copy is the
same snapshot under the same log and adds no entry (section 5.7); the
next declaration names it as `previous`. Rebuilding from Canton, a
declaration whose `history` equals that of the declaration it replaced is
an observer change.

A publisher MUST NOT archive a declaration whose snapshot no active
declaration commits to.

Every member of a log entry is a declaration field (`asOf`, `feedId`,
`merkleRoot`, `revision`), and each declaration's `history.previous` names
the one before it, so anyone who reads the declarations can rebuild the
log from Canton alone while they are not pruned. Publication order
(section 9.2) is not on the ledger and can differ.

A proof that one log extends another binds only for someone who holds the
earlier root. Once earlier declarations are pruned, Canton alone cannot
show that a rebuilt log did not drop or change a snapshot. Anyone who kept
an earlier root catches it: an observer or validator that recorded the log
roots it saw and still sees the later ones (as Certificate Transparency
monitors do; a root-mode feed serves every head's created-event blob, so
anyone can), or a consumer whose item's snapshot root is no longer in the
log. A validator SHOULD record every log root it sees and check every later
log against them; the reference validator does.

Once a consumed declaration is pruned, Canton no longer holds its record
time: its root is proven on Canton only to have existed by the head's
record time, and the item's `anchor.record_time` becomes the publisher's
statement, confirmable by anyone who recorded it while the declaration was
on the ledger. In full mode, the pruned declaration's items are no longer
readable on Canton either; the archive still serves them under the
visibility rules. Canton does not keep any of this for good: whoever
needs it records it while the declarations are on the ledger.

Order of operations: compute the root and the new log root; create the
declaration (directly, or through a choice on the head); **stamp** each item's `evidence.anchor`; sign each completed item.
The anchor is:

| Member | Meaning |
| --- | --- |
| `contract_id`, `update_id`, `record_time` | Of the declaration's create. The declaration is later archived; the anchor still names it |
| `mode` | `root` or `full` |
| `merkle_root` | The root |
| `tree_size` | Number of leaves including padding, decimal string |
| `leaf_index` | This item's leaf index, decimal string |
| `leaf_salt` | This item's salt |
| `inclusion_path` | Section 5.5 |

## 7. Signatures

Every served item carries a detached signature by one key:

```text
signing_input = ASCII("cadf-item-signature-v0") || 0x00 || canonical_json(item without "signature")
signature     = { "key_id": <id>, "alg": <alg>, "sig": base64(sign(key, signing_input)) }
```

The signature covers the completed item, anchor included, so signing
happens after the declaration exists. The leaf excludes both. The ASCII
prefix separates CADF item signatures from any other use of the key.

**Algorithms.** This version defines two. Keys and signatures are raw
bytes, in the encoding of the algorithm's own standard:

| `alg` | Algorithm | Public key | Signature |
| --- | --- | --- | --- |
| `ed25519` | Ed25519 (RFC 8032) | 32 bytes | 64 bytes |
| `ml-dsa-65` | ML-DSA-65 (FIPS 204), post-quantum | 1952 bytes | 3309 bytes |

`ml-dsa-65` is pure ML-DSA (FIPS 204 algorithms 2 and 3) with an empty
context string, never the pre-hash variant HashML-DSA. A publisher SHOULD
sign hedged, the FIPS 204 default; a verifier accepts hedged and
deterministic signatures alike. Signing an item twice therefore gives two
different signatures, and readers compare copies of an item with their
signatures, so a publisher MUST sign each item once, store the signed item
and serve that copy everywhere.

A verifier MUST implement both algorithms. It MUST fail an item whose
`alg` it does not implement, rather than skip its signature, and one whose
`signature.alg` is not the `alg` of the key that `key_id` names. A new feed
SHOULD sign with `ml-dsa-65`: a verifier trusts a retired key for as long as
the feed serves its items, so the signature has to outlast the day's
cryptography.

Public keys are published in the discovery document and at
`/keys/<key_id>` for the life of the feed, retired keys included. The signer
only needs a `sign(bytes) -> bytes` operation, so a key service such as a
KMS can hold the private key.

Key ids are opaque to verifiers, which look a key up by its exact id. A
publisher SHOULD derive the id from the key itself:

```text
key_id = feed_id || "-" || alg || "-" || lowercase_hex(SHA-256(public_key))[0:16]
```

where `public_key` is the raw key. For example, feed id `example-equity` and
the all-zero 32-byte Ed25519 key (32 bytes of `0x00`) give
`example-equity-ed25519-66687aadf862bd77`. Such an id is public, changes
whenever the key rotates, and says nothing about where the private key is
held. The reference library implements it as `signingKeyIdFor`.

A key id names one public key and one `alg` for the life of the feed. This
follows from the rules above: every item stays served as it was signed, and
its key stays published under its id. Another key is always another id; only
a key's `status` and validity change. Discovery is not signed, so a reader that
keeps state SHOULD remember the public key and `alg` of each key id it
accepted an item under, and refuse a discovery document that lists another
one under that id: a host can list its own key there and sign as the
publisher.

**Changing algorithm.** A publisher moves to another algorithm by key
rotation: it publishes a key of the new algorithm, signs new items with it
and retires the old key, whose earlier signatures keep verifying. A
declaration names its key by id only (`signingKeyId`), so neither the
declaration contract nor the leaf hash changes, and a later version can add
an algorithm the same way. What protects the items an old key signed, once
its algorithm is broken, is the anchor and not the signature: each is
committed by a declaration, and through the log by the head (section 5.7).

## 8. Corrections

Items and declarations are never changed. A correction is a **new snapshot
revision** for the same date:

- It is a new declaration whose `supersedes` names the contract id of the
  latest earlier declaration for that date. It is appended to the log like any declaration: its `history.previous` is the
  head when it is created, which may be another date's declaration, while
  `supersedes` still names the declaration it corrects, which may be
  archived.
- It contains only the corrected items. Each has a new `item_id`
  (`...:<date>:r<revision>`), the same `as_of`, and `replaces` set to the id
  of the item it corrects (the previous revision's id for that metric and
  dimensions).
- The effective items for a date are the revision 1 items, each replaced by
  its latest correction. The superseded items stay served and keep
  verifying: against their own declaration while it is on the ledger, and
  through the head.
- A correction passes the same release rule as any other change of the
  metric: it is always a release, under the methodology it cites, never a
  hold.
- It leaves earlier holds as they are: a held item, point or flow, published
  before the correction keeps the earlier value, and one published after it
  that repeats this release has the corrected value and its `released_at`
  (sections 4.2 and 4.4). When the series was released again on a later date,
  a hold repeats that release, not this one.
- Feed pages list supersessions at document level (`supersessions`).

A flow correction (section 4.4):

- corrects the item that released a period, on that item's date. A held
  flow item MUST NOT be corrected;
- carries the period of the item it replaces, unchanged, and its value is
  recomputed over that period. A correction never moves a period boundary;
- has a `release.released_at` after that of the item it replaces.

A reader takes, for each period, its latest revision (section 9.6).

## 9. Documents and routes

All routes are public, read-only and cacheable. A publisher serves them
under one base URL, which can serve several feeds. The discovery document,
the methodology versions and the signing keys are the publisher's and are
served once, at the base URL; each feed's pages, Atom feed, archive and log
are under the feed's own path. Discovery, feed pages, archives, logs and
methodology files carry `spec_version` `0.3`; a reader refuses any other
version. The reference layout is:

| Route | Scope | Returns | Schema |
| --- | --- | --- | --- |
| `/.well-known/canton-asset-feed.json` | Publisher | Discovery document, listing every feed | [`discovery.schema.json`](schema/discovery.schema.json) |
| `/methodology/<name>` | Publisher | One methodology version, byte for byte as hashed | [`methodology.schema.json`](schema/methodology.schema.json) |
| `/keys/<key_id>` | Publisher | One signing key (the `signingKey` object of the discovery document) | `common.schema.json#/$defs/signingKey` |
| `/<feed_id>/feed.json` | Feed | A feed page | [`feed.schema.json`](schema/feed.schema.json) |
| `/<feed_id>/feed.atom` | Feed | The same items as Atom 1.0 | Section 9.3 |
| `/<feed_id>/archive/<date>` | Feed | Every snapshot of the feed for that date | [`archive.schema.json`](schema/archive.schema.json) |
| `/<feed_id>/log?start=&limit=` | Feed | The feed's head and a page of log entries | [`log.schema.json`](schema/log.schema.json) |
| `/<feed_id>/log/consistency?from=` | Feed | A consistency proof from an earlier log size to the head's | [`log.schema.json`](schema/log.schema.json) `$defs/consistency` |

Paths are relative to the base URL, for example
`https://feed.example.com/example-equity/feed.json` for the feed
`example-equity` under the base URL `https://feed.example.com`. In this
layout the feed ids `keys` and `methodology` are not used.

A consumer starts from the discovery document and MUST take each feed's
`feed_url`, `atom_url`, `archive_url_template` and `log_url` from it; it
MUST NOT construct them from the base URL or the feed id. The layout above
is the reference layout, which the reference server implements and a
publisher SHOULD follow; a publisher MAY place the feed routes elsewhere,
and the discovery document then says where. The discovery document is
always at `/.well-known/canton-asset-feed.json` under the base URL, and the
signing keys at `/keys/<key_id>` under it. A methodology version is at the
URL that items name in `evidence.methodology`.

**Before the first declaration** a feed is already in discovery, and its
methodology and the signing keys are served. Its feed page has no items, with
`next` `start` and `has_more` `false`, its Atom feed has no entries, and its
archive, log and consistency routes answer 404.

### 9.1 Discovery

`/.well-known/canton-asset-feed.json` lists the publisher (party id,
display name, optional CNS name), the network, every feed the base URL
serves (its URLs, profiles, mode, whether it is anchored, and `history`,
always `log`, section 6), every signing key ever used with its
status and validity, the observer parties, and the declaration template
(package name, template, and the package id of the release new declarations
are created under). The pinned id does not exclude other releases: a
publisher creates by package name, so after an upgrade its earlier
declarations keep the release that created them, and a validator accepts
any release section 15 lists as well as the pinned one. The reference
publisher pins 0.6.0. Every feed also has `log_url`, the URL of its log
document (section 9.5). Each `feed_id` and each signing key's `key_id` appears
once in discovery: a reader MUST refuse a document that repeats one, and
records nothing from it.

**CNS discovery.** The discovery URL MAY also be written to the `url` field of
the publisher's CNS (ANS) entry. A consumer that starts from a CNS name reads
the entry from a Scan API it trusts (`GET /api/scan/v0/ans-entries/by-name/<name>`:
`entry.name`, `entry.user`, `entry.url`, `entry.expires_at`), takes
`entry.url` as the discovery URL (an `https` URL; a base URL is also accepted
and gets the discovery path of section 9), fetches and checks that document as
usual, and MUST refuse it unless `publisher.party_id` equals `entry.user` and,
when the document has `publisher.cns_name`, that equals the entry's name. An
expired entry is refused. The entry's `description` is free text and unused.

### 9.2 Feed pages, cursors and `ETag`

A feed page carries `spec_version`, `feed_id`, `publisher`, `network`,
`generated_at`, `next`, `has_more`, `supersessions` and `items`.

Items are in **publication order**: snapshots in the order they were
published, and within a snapshot in leaf order. A correction is published
after the snapshot it corrects.

`GET <feed_url>` below is the feed's `feed_url` from discovery
(`/<feed_id>/feed.json` in the reference layout).

- `GET <feed_url>` returns the newest items: at least every item of the
  latest published snapshot.
- `GET <feed_url>?since=<cursor>` returns the items published after the
  cursor, oldest first, up to a publisher-chosen page size.
- `start` is a reserved cursor: the position before the first item ever
  published. `GET <feed_url>?since=start` returns the feed from its first
  item, so a consumer with no stored cursor walks the whole history from it.
  A publisher MUST accept `start` and MUST NOT issue it for any other
  position; on a feed with no items yet, `next` is `start`.
- `next` is always present. It is an opaque cursor (`^[A-Za-z0-9_-]{1,512}$`)
  that points after the last item of the page (or repeats the request's
  cursor when the page is empty). `has_more` is `true` when more items
  already follow it. A consumer stores `next` and polls with it.
- `supersessions` lists, for the items in the page, each
  `{ "item_id": <replaced>, "replaced_by": <correction> }`.
- Every response carries a strong `ETag`. A request with a matching
  `If-None-Match` gets `304 Not Modified` with no body, so a daily poll costs
  one request when nothing changed.

### 9.3 Atom mapping

| Atom 1.0 | CADF |
| --- | --- |
| `feed/id`, `feed/title`, `feed/author` | Publisher party id, display name, CNS name |
| `feed/updated` | `generated_at` |
| `entry/id` | `item_id` |
| `entry/updated` | `as_of`, for points and flows alike |
| `entry/title`, `entry/summary` | Human-readable metric, value and unit; for a point, `as_of` and `release.value_as_of`; for a flow, its period. The text of a flow MUST NOT say whether the value is held: without the methodology a server cannot tell a hold from a lagged release |
| `entry/category` | `asset.asset_class` and `metric` |
| `entry/link rel=alternate` | Methodology URL |
| `entry/content type=application/json` | The full served item, canonical JSON |
| Autodiscovery | `/.well-known/canton-asset-feed.json` |

Verification uses the embedded JSON item, never the Atom text. Because
`entry/updated` is `as_of`, entries sort in snapshot order; a held flow is a
new entry with an old period.

### 9.4 Archive

The feed's archive (`archive_url_template` with `{date}` replaced,
`/<feed_id>/archive/<date>` in the reference layout) returns every snapshot
of the feed for that date, superseded ones
included, in revision order. Each snapshot has its revision, `as_of`,
methodology URL and hash, signing key id, the declaration reference
(contract id, update id, record time, mode, root, tree size, created-event
blob, `supersedes`), the leaf hashes of its padding leaves, and its served
items. From an archive entry anyone can rebuild the tree and check its root.

The declaration reference MAY also carry `template_id`, the declaration's
template id in package-id form (`<package id>:Cadf.Declaration:CadfDeclaration`),
and `synchronizer_id`, the synchronizer its create was committed on, both as
the ledger reported the create. With the created-event blob they are what a
party that is not an observer needs to disclose the declaration (section 12,
step 7). A snapshot anchored before they were recorded has neither.

`synchronizer_id` is the creation synchronizer, not necessarily where the
contract is assigned now. A publisher SHOULD NOT reassign a declaration; one
that does serves the synchronizer it is assigned to now. A checker treats the
served value as a hint (VERIFY, route B).

Each snapshot also carries:

| Member | Meaning |
| --- | --- |
| `declaration.log_index` | The position of the declaration's entry in the log (section 5.7), decimal string. Never changes |
| `declaration.history` | The declaration's `history` as created: `size`, `root`, and `previous` (a contract id, or `null` for the feed's first declaration) |
| `log_proof` | The entry's inclusion in the head's log: `head_size`, `head_root` (the head's `history.size` and `history.root` when the document was served) and `inclusion_path` (section 5.5, for `log_index` in a log of `head_size` entries) |
| `consistency_proof` | The consistency proof (section 5.7) from the log of `history.previous` (size `history.size - 1`) to this declaration's log; `null` for the feed's first declaration, which has no `previous` |

`log_proof` follows the head, so an archive changes with every new head
even when its own snapshots do not: its `ETag` changes then too.

The created-event blob of a full-mode declaration is served only when all
its items are public, because the blob carries the items. The archive is
part of conformance: it MUST be kept for the life of the feed, and so MUST
every entry of the log.

### 9.5 Log

Every feed serves its log document at its discovery `log_url`
(`/<feed_id>/log` in the reference layout). It carries `spec_version`,
`feed_id`, `publisher` (party id, display name, optional CNS name),
`network`, `generated_at`, `head` and `entries`:

| Member | Meaning |
| --- | --- |
| `head` | The head, the last entry's newest declaration: `contract_id`, `update_id`, `record_time`, `mode`, `merkle_root`, `history` (`size`, `root`, `previous`), `created_event_blob`, and when known `template_id`, `synchronizer_id` and `observers` (its observer parties) |
| `entries` | One page of log entries in order, each `{ log_index, as_of, revision, merkle_root, contract_id, active }` and, after an observer change, `observer_changes`: the entry's members (section 5.7), the contract id of the declaration that anchored it, whether the entry's newest declaration is still active, and the contract ids of its observer changes' copies, oldest first (section 6, Observer changes). The entry's newest declaration is its last copy, else the one that anchored it; the next entry's `previous` names it |
| `next_start` | Present when more entries follow the page: the `start` of the next one |

`GET <log_url>?start=<i>&limit=<n>` returns the head and the entries from
index i, oldest first, at most n of them. `start` defaults to 0, and `limit`
defaults to and is at most 10000, so a daily feed's log is one page for
decades. A reader follows `next_start` until it is absent and joins the
pages: together they hold every entry, `head.history.size` of them. Every
page names the same head; a page with another head means a new head
arrived, and the reader starts again. A `start` at or past the head's size
is refused (400).

From the whole log anyone rebuilds it, checks that its root is
`head.history.root`, and computes any inclusion or consistency proof. The
head's created-event blob is served under the archive's rule (always in
root mode; in full mode only when all its items are public): with it, a
Canton application can reference the feed's whole history in its own
transactions through explicit disclosure, and any party can check the head
(section 12). The response carries a strong `ETag`, which changes with
every new head.

`GET <log_url>/consistency?from=<m>`, for m from 1 to the head's size,
returns `{ from, to, head_root, proof }`: `to` and `head_root` are the
head's `history.size` and `history.root`, and `proof` is the consistency
proof from size m to size `to` (section 5.7). A reader that recorded a head
(m, r) checks that the current log extends it without reading the entries:
the proof verifies from r to `head_root`. Another m is refused (400). The
response carries a strong `ETag`.

### 9.6 Reading flows

A flow amount is identified by its series (`feed_id`, `metric` and
`dimensions`) and its period (`period_start`, `period_end`), never by
`item_id` or `as_of`: holds repeat a period under new ids (section 4.4), and
corrections publish new revisions of it (section 8).

- **One value per period.** Group a series' flow items by period. The
  period's amount is the `value` of its item with the latest
  `release.released_at`. Every item of a period carries the `released_at`
  of one revision of the period's release: the release and its holds that
  of revision 1, a correction its own later time, and the holds published
  after a correction that of the correction. So the item with the latest
  `released_at` repeats the latest revision the reader holds, whether the
  reader holds that revision or only a hold of it. Items with the same
  `released_at` carry the same amount. Holds add nothing of their own.
- **Add distinct periods only.** The amount over a range is the sum of the
  amounts of the distinct periods in it. A reader MUST NOT add a series'
  items by `as_of`: that counts a held period once per day.
- **Coverage.** A series covers `[first period_start, last period_end)`.
  Before its first `period_start` there is no data, not zero. Time after
  its last `period_end` is not yet released, not zero. In a valid feed the
  periods inside the coverage are contiguous (section 4.4).
- **Ranges.** A range that starts or ends inside a period cannot be read
  from the feed: periods are never split.

## 10. Methodology

The methodology file is the publisher's configuration: its format version
(`cadf_methodology`, `0.2`), the feed id, spec version, default asset,
`freeze_tags`, and one entry per published metric with its key, kind
(`point` or `flow`, section 3.3), unit, profile, source key and parameters,
description, dimensions, trust, aggregation, tags, series start date
(optional for a point, required for a flow), and its release `rule` (`schedule`, `lag_days`, `round_down`,
`never_decrease`, `large_change_holdout`, `max_share`, `min_contributors`,
`freeze`; every part is present, `null` or `false` turns it off).

An entry MAY carry its own `asset`, which its items then carry instead of the
file's default asset.

An entry MUST also satisfy these rules, which a validator checks:

- No two entries share a key and dimensions, whatever their assets: an item
  could not say which of them it follows (section 3.1).
- For a profile key, `kind` and `unit` equal the profile's (section 11).
- A flow sets `series_start`, sets `never_decrease` to `false`, and sets
  `round_down`, `large_change_holdout` and `max_share` to `null` (section
  4.4).
- A `large_change_holdout`'s `threshold_by` names a point of the same
  methodology.
- A later methodology version keeps a released flow's `series_start`
  (section 4.4), and every series' kind and unit (section 3.3); a validator
  checks both across consecutive snapshots.

A flow whose source measures period boundaries only approximately MUST state
its edge rule in `description` (section 3.3). No public data shows whether
a source is approximate, so this is the publisher's obligation, not a
validator check (section 16, methodology adherence).

```text
methodology_sha256 = SHA-256( canonical_json(methodology file) )
```

A methodology version is served at `/methodology/<name>` for the life of
the feed, and a name is never reused for different content under the same
base URL, whichever of its feeds it belongs to. Adding,
removing or retuning a metric is a new methodology version, and its new hash
shows the change in every later declaration.

## 11. Profiles

A profile (`spec/profiles/<name>/`) is a page and a `profile.json`
([`profile.schema.json`](schema/profile.schema.json)) that fix metric keys,
units, kinds (point or flow, section 3.3), allowed dimensions and disclosure
rules for one asset class. Every key of a profile is `<profile name>/<name>`;
extension keys are never part of a profile. A published key never changes
meaning; a new meaning is a new key. Before 1.0 a key MAY be retired in a
minor version; a retired key is never used again, with any meaning. A
profile lists the vocabulary; a publisher publishes the subset its
methodology lists, and each methodology entry restates the profile's unit
and kind for its key.

A profile has two kinds of rules:

- **Vocabulary** rules apply to the profile's own keys: the key is declared,
  the unit and kind are the declared ones, every dimension the metric
  declares is present, and no other dimension or value is used.
- **Disclosure** rules apply to every item that names the profile, extension
  items included. A public aggregate profile requires `public` visibility,
  `publisher` aggregation and a `privacy.suppression` rule, and forbids
  identifiers of companies, registers, holders or positions (as dimensions or
  as a single-security asset id). A profile of kind `restricted` has no
  disclosure rules that a validator checks.

An item names its profile by name and version, and the version's definition
never changes once published. A validator that does not have the definition
warns that it did not check the profile's rules; it does not fail the item,
and does not report that the item passed them.

See [`profiles/TEMPLATE.md`](profiles/TEMPLATE.md).

## 12. Verifying an item

1. Parse strictly (no duplicates, no numbers) and validate against
   `item.schema.json#/$defs/served`.
2. Recompute the hashed bytes and the leaf hash with `evidence.anchor.leaf_salt`.
3. Fold `inclusion_path` and compare with `merkle_root`; check the path
   shape against `leaf_index` and `tree_size`.
4. Verify `signature` with the key named by `key_id` from discovery or
   `/keys/<key_id>`.
5. Fetch the methodology the item names and check its hash. Its entry for
   the item's metric gives the kind (section 3.3): the item carries a period
   exactly when the kind is `flow`; the period is on the grid, ends at or
   before the snapshot's cutoff and starts at or after `series_start`; and
   `release.value_as_of` is the day before `period_end`. A correction keeps
   the period of the item it replaces (section 8).
6. From the archive and the log document: the entry
   built from the item's `feed_id`, `as_of`, revision (from its `item_id`,
   section 3.1) and `anchor.merkle_root` is the entry at the snapshot's
   `log_index`, and its `log_proof` path folds to the head's `history.root`
   (section 5.7). A validator also rebuilds the log from the log document,
   and checks that it extends every log root it recorded before (section 6,
   History).
7. Optionally, confirm on the ledger the declaration that commits the
   item, by reading it with Ledger API read access as the publisher or an
   observer, or, as any party on a participant connected to the same
   synchronizer, by exercising `CadfDeclaration_Check` with its created-event
   blob as a disclosed contract (section 15). That declaration is the head:
   it is active and holds the served log root and size, publisher and feed.
   The item's own declaration being archived is not a failure; an archived
   declaration whose entry the head's log does not contain is.

The reference validator runs these checks, and the feed, archive and
declaration checks, against a served feed:

```text
cadf validate <base-url> [--since <cursor>] [--date <YYYY-MM-DD>]... [--state <file>] [--ledger [--disclosure]] [--json]
```

It exits 0 when every check passes, 1 when one fails and 2 on a usage
error. `--since start` walks the whole history. `--state` names a file of
recorded heads: each run checks every feed's log against them. The head of
a feed that passed [VERIFY, Check the log, step 4](VERIFY.md#check-the-log)
then takes the place of its earlier ones, and a feed that did not pass keeps
its earlier heads. An archive that
cannot be read holds a head back when it was asked for with `--date` or the
log has an entry of its date. `--ledger` adds step 7 as a reader of the
declarations; `--ledger --disclosure` adds it as any party, through
explicit disclosure. The package README lists the `CADF_LEDGER_*`
environment variables they read.

[`VERIFY.md`](VERIFY.md) states every check in full, including the
snapshot, declaration and release-rule checks, and how a reviewer with
access to the publisher's records recomputes a value.

## 13. Decisions this text fixes

| Question | Answer |
| --- | --- |
| Leaf order | `item_id` ascending by UTF-8 bytes; padding last (5.3) |
| Odd leaves | RFC 6962 split at the largest power of two below n; never duplicated (5.4) |
| Held values | Repeat value, `value_as_of` and `released_at` of the last release, in its latest revision recorded before the hold (4.2); a held flow also repeats its period (4.4) |
| Next release | `next_release_not_before` is the next date the schedule releases on, plus one day; `null` while frozen (4.1) |
| Point rule parts | Hold out large changes, then shares, then the contributor gate, then sum, round down, then never decrease (4.5) |
| Cadence | At most one snapshot per UTC day; days may have none (3.3) |
| Points and flows | The methodology entry's `kind` decides; a profile key's kind is the profile's; a flow item carries `[period_start, period_end)`, a point item no period (3.3) |
| Period grid | Both boundaries at UTC midnight, start before end, end not after the snapshot cutoff; one-day grid in 0.x (3.3) |
| Cutoff | `as_of` stays `D T23:59:59Z` for points and flows; the cutoff is `D+1 T00:00:00Z` (3.3) |
| Flow periods | A release covers `[P, E)`, from the previous release's end (or `series_start`) to the end of the value date; held only when the schedule does not release, the metric is frozen, a gate failed or E is not after P; `series_start` never changes once released (4.4) |
| Flow rule parts | `round_down`, `never_decrease`, `large_change_holdout` and `max_share` are invalid on a flow; `threshold_by` names a point; `min_contributors` gates the whole period (4.3, 4.4) |
| Flow corrections | Correct a release, never a hold; keep its period; released after it; earlier holds keep the earlier value (8) |
| Atom `updated` | `as_of` for every item (9.3) |
| Reading flows | One value per period, that of its item with the latest `released_at`; add distinct periods only, never by `as_of` (9.6) |
| Held flows in snapshots | Every snapshot repeats them, so holds can be checked from public data (4, 4.4) |
| Retired keys | Before 1.0 a key may be retired in a minor version and is never used again (11) |
| Correction ids | Same id with `:r<revision>`, `replaces` names the corrected id (3.1, 8) |
| Numbers | Decimal strings everywhere; no JSON numbers in any document (1) |
| Log entry | Canonical JSON of `as_of`, `feed_id`, `merkle_root`, `revision`, unsalted, leaf prefix 0x00 (5.7) |
| Log scope | One log per feed, one entry per declaration in creation order, corrections included; observer changes add none (5.7) |
| Consistency proof | RFC 9162 2.1.4, an unsided array of hashes; empty for equal sizes; size 0 invalid (5.7) |
| Archiving | One active declaration per feed through `CadfDeclaration_Advance`; never archive a declaration no active one commits to (6) |
| Observer changes | `CadfDeclaration_RemoveObservers`, then `CadfDeclaration_AddObservers` in a later transaction, on the head before the next declaration; the next declaration keeps the head's observers (6) |
| Finding the head | Discovery `log_url`, then the log document's `head` (9.1, 9.5) |
| Archive log proofs | Inclusion into the current head, served at request time; consistency from the previous declaration's log, fixed (9.4) |

## 14. Test vectors

[`../vectors/`](../vectors/) holds the test vectors, and
[its README](../vectors/README.md) describes each file: canonical JSON,
Merkle trees and paths, signed snapshots in both modes with both signature
algorithms, a correction, history logs and their proofs, item ids and leaf
order with dimensions, flow and point series, and the values a point's rule
publishes. A conforming implementation reproduces all of them that concern
what it does: a reader needs no publisher's rule engine.

A case that breaks a rule of [VERIFY](VERIFY.md) names the check or the step
that reports it (`checks`, `steps`), and `checks` come with the reference
validator's text. The checks and steps, and the item or series each
is about, are normative. The texts are informative: another implementation
may word its messages differently.

## 15. Reference contract

The declaration of section 6 is the template `Cadf.Declaration:CadfDeclaration` in the Daml
package `cadf-declaration` (source in [Fairmint/cadf `daml/`](https://github.com/Fairmint/cadf/tree/main/daml), Apache-2.0). It depends only on
`daml-prim` and `daml-stdlib`. Its `ensure` clause refuses a create unless
`feedId` is non-empty, `methodologyHash` and `merkleRoot` are each 64 lowercase hexadecimal
characters, `items` is empty in `Root` mode and non-empty in `Full` mode, `revision` is at least
1 and is 1 exactly when `supersedes` is none, `observers` has no repeats and does not name the
publisher, and `history` has a `size` of at least 1, a `root` of 64 lowercase hexadecimal
characters, and a `previous` exactly when its `size` is more than 1.

| Version | Daml SDK | LF target | DAR | SHA-256 | Package id |
| --- | --- | --- | --- | --- | --- |
| 0.6.0 | 3.4.11 | 2.1 | `cadf-declaration-0.6.0.dar` | `8861c9131ca98d09451ce68d5107a82aa097b8f9c48a60dde37a1183c4a590eb` | `b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f` |

0.6.0 is not a smart contract upgrade of 0.5.0 (`2c451fa9…`), which it replaces: a feed
anchored under 0.5.0 archives its 0.5.0 declarations (under the 0.5.0 package, while it is still
vetted), then starts a new log under 0.6.0 from a date after the last one it anchored under
0.5.0, so no command id (section 6) or archive date (section 9.4) is reused. Readers drop the heads
they recorded of the old log. A later version MUST be a smart contract upgrade of 0.6.0, so a
declaration created under an earlier version can be exercised through a later one.
The check choice is:

```daml
nonconsuming choice CadfDeclaration_Check : CadfDeclaration
  with
    checker : Party
  controller checker
  do
    pure this
```

Any party can exercise it as `checker` and gets the declaration's fields back; it creates, archives
and changes nothing. A party that is not a stakeholder can see the contract only through explicit
disclosure: it submits the exercise with the served `created_event_blob` (of the log document's
head; and, when served, `template_id` and `synchronizer_id`, the latter as a hint) as a disclosed contract. The
exercise pins the package id of the released version (0.6.0). It names the template by
package name and sends that package id as its package selection preference (the package-id template
id in commands is deprecated in Canton 3.x). The choice that runs is then the released one above,
not whichever vetted package named `cadf-declaration` the participants prefer. The checker
confirms that the exercised event reports that package, which also catches a participant that
ignores the preference. The check's package says nothing of the package that created the
declaration: only a sent `template_id` makes the ledger confirm that. The submitting participant
checks that the blob authenticates against the contract id, and the publisher's participant, which
confirms as the signatory's, refuses the exercise unless the declaration is active. A successful
check therefore shows that the declaration exists, is active at that point and holds the returned
fields. Each check is a transaction that the checker's participant pays traffic for; the publisher,
an informee, sees which party checked. The participants of the checker and of the publisher must vet
the pinned version; observers are not informees of a check.

The field `history` has type `History` (`size : Int`, `root : Text`,
`previous : Optional (ContractId CadfDeclaration)`). The choices that follow a declaration or change
its observers are below. `Snapshot` holds the fields of section 6 that change from one snapshot to
the next (`asOf`, `specVersion`, `profiles`, `methodologyHash`, `mode`, `merkleRoot`, `items`,
`signingKeyId`, `revision`, `supersedes`) and `logRoot`, the root of the head's log with the new
entry appended:

```daml
choice CadfDeclaration_Advance : ContractId CadfDeclaration
  with
    snapshot : Snapshot
  controller publisher
  do
    create this with
      asOf = snapshot.asOf
      -- ... every other field of the snapshot, then:
      history = History with
        size = history.size + 1
        root = snapshot.logRoot
        previous = Some self

choice CadfDeclaration_AddObservers : ContractId CadfDeclaration
  with
    added : [Party]
  controller publisher
  do
    assertMsg "add at least one observer" (not (null added))
    assertMsg "an added party must not be an observer already" (all (`notElem` observers) added)
    create this with observers = observers ++ added

choice CadfDeclaration_RemoveObservers : ContractId CadfDeclaration
  with
    removed : [Party]
  controller publisher
  do
    assertMsg "remove at least one observer" (not (null removed))
    assertMsg "a removed party must be an observer" (all (`elem` observers) removed)
    create this with observers = filter (`notElem` removed) observers
```

The advance cannot change the publisher, the feed or the observers, and builds the history
itself, so the next declaration names the one exercised as `previous` and has one log entry more.
Every choice that follows a declaration is consuming and archives it, so conflict detection lets
it have one successor, and each observer, an informee of the whole exercise, sees the next
declaration created under the advance of the one it follows. The ledger checks nothing else: not
the log root, and not that a feed has one chain, since the publisher as sole signatory can create
a declaration directly (Canton 3.x has no contract keys that could make a feed's head unique).
Validators check the log root (section 12); only a reader of the declarations sees a second chain
(section 16).

The build is reproducible: `dpm build` of this source with the SDK above gives these bytes. A
validator recognizes a declaration by this package id and the template name. A publisher
creates it by package name (`#cadf-declaration`) and template name, so it needs no generated
bindings. Each participant that hosts the publisher or an observer must vet 0.6.0 before the
first declaration created or exercised under it: an observer is an informee of the advance that
archives a declaration it observes and of the create of the next one. A publisher creates and
exercises with 0.6.0 as its package selection preference, which is also the package a check
names.

## 16. Enforcement boundary

What each guarantee rests on. "Ledger" is the Daml contract of section 15 as Canton runs it;
"validator" is any implementation of the checks of section 12 and
[`VERIFY.md`](VERIFY.md), the reference validator included; "reader" is a validator run with
Ledger API read access as the publisher or an observer, and "any party" one that checks through
explicit disclosure ([VERIFY, Check a declaration on Canton](VERIFY.md#check-a-declaration-on-canton)).
A guarantee marked publisher trust has no check that can fail.

| Guarantee | Enforced by | Where |
| --- | --- | --- |
| A declaration is well formed: a non-empty `feedId`; `methodologyHash`, `merkleRoot` and the history root 64 lowercase hex characters; `items` non-empty in `Full` mode and empty in `Root` mode; `revision` at least 1, and 1 exactly when there is no `supersedes`; observers without repeats or the publisher; history `size` at least 1, and a `previous` exactly when it is more than 1 | Ledger (`ensure`) | Section 15 |
| A declaration exists, is signed by the publisher and is active now | Ledger; a validator sees it only as a reader or any party | [VERIFY, route A and B](VERIFY.md#check-a-declaration-on-canton) |
| A declaration created through `CadfDeclaration_Advance` has the same publisher, feed and observers as the one it follows, and a history one entry longer naming that one as `previous`. The choice archives the declaration it follows, so it has one successor through the choices; `CadfDeclaration_AddObservers` and `CadfDeclaration_RemoveObservers` keep the snapshot and history and only add or only remove observers. A declaration the publisher creates directly passes no such check | Ledger (consuming choices) | Section 15 |
| The head's log root is the root of the feed's snapshot roots in order, and every served snapshot has its entry in it | Validator, rebuilt from the log document and the archive | [VERIFY, Check the log](VERIFY.md#check-the-log), steps 1 to 3 |
| An item is unaltered, in its snapshot root, in the log, signed by a key valid at its anchor time, and under the methodology it names | Validator, from the public routes | Section 12, [VERIFY, Check an item](VERIFY.md#check-an-item) |
| Each item's id (section 3.1), its metric, dimensions, unit, trust, aggregation, schedule, `privacy.suppression` and asset against its methodology entry (section 10), its profile's vocabulary and disclosure rules (section 11), its kind and period against its methodology entry (section 3.3), its release block (section 4.1: `value_as_of` not after the snapshot date, `released_at` not after the anchor's `record_time`), and each snapshot's correction chain (section 8) | Validator, per item and snapshot | [VERIFY, Check an item](VERIFY.md#check-an-item) and [Check a snapshot](VERIFY.md#check-a-snapshot) |
| A released series, point or flow, stays in every later snapshot its methodology lists it in, and keeps its kind and unit. A flow series' periods are contiguous, it is released and held only as its rule allows, and each hold repeats the latest revision of its period recorded before it | Validator, over a series, for the consecutive snapshots it read | [VERIFY, Check the release rules](VERIFY.md#check-the-release-rules), S1 to S9 |
| The public release rule parts of a point (`daily`, `quarter_start`, `lag_days`, `round_down`, `never_decrease`, `freeze`, held values) hold across consecutive snapshots | Validator, over a series, for the consecutive snapshots it read. The reference validator reports a point that breaks one as a warning, which does not fail the feed | [VERIFY, Check the release rules](VERIFY.md#check-the-release-rules), P1 to P6 |
| No active declaration of the feed other than the head exists (any one fails) | Reader only: only a party that sees the declarations can list the active ones | [VERIFY, route A](VERIFY.md#route-a-as-the-publisher-or-an-observer), step 4 |
| No snapshot was dropped or changed since an earlier read | Whoever recorded an earlier head and still checks it; Canton alone after pruning does not | [VERIFY, Check the log](VERIFY.md#check-the-log), step 4 |
| The per-contributor rule parts (`large_change_holdout`, `max_share`, `min_contributors`, on points and on flows) were applied | A reviewer with the publisher's restricted record, and only against that record | [VERIFY, Recompute a value](VERIFY.md#recompute-a-value) |
| A published value follows from the source data | Publisher trust, or a reviewer replaying the publisher's own stored inputs | [VERIFY, Recompute a value](VERIFY.md#recompute-a-value) |

What no check detects, or detects only for some readers, so a consumer relies on the publisher
for it:

- **The values themselves.** The format commits to a number and proves it was not changed. It does
  not prove the number is right: values are computed from the publisher's off-ledger data, which
  the validator never reads. A reviewer's recomputation uses the publisher's stored record and the
  input hashes the publisher wrote in it, and a source that cannot be read as of a past date can
  only be compared item by item.
- **Methodology adherence.** The hash proves which methodology a snapshot names and that the
  items list metrics it defines. It does not prove the publisher computed each metric as the
  methodology's text says, or that the methodology matches the profile's meaning for the key.
  Nor does it show whether a flow's source measures period boundaries exactly; a methodology
  whose source does not states its edge rule (section 10).
- **Holdouts and other rule inputs.** Whether a contributor was held out, or a threshold met, depends
  on per-contributor values that are not public. A publisher that applies none of them still
  publishes items that pass every public check.
- **Which declarations exist.** The sole signatory can create a declaration, archive one, or start
  a second chain by creating a declaration directly: the ledger checks the link
  from `next` to `previous`, not that a feed has one chain or that the log root is right. A
  reader's fork check sees a second chain while both are active. A validator holding a recorded
  head sees it only when the publisher serves the second chain in place of the first. A
  validator with only the public routes, or an any-party check, sees the one chain it is served.
- **That the host speaks for the party.** A validator takes the publisher's party id and signing
  keys from the discovery document it fetched. Started from a base URL, nothing binds the URL to
  the party, so the consumer pins the base URL, and the party and key it expects, itself. Started
  from a CNS name (section 9.1), the validator and the consumer check that the document's
  publisher is the entry's owner, which binds the host to the party as far as the Scan API they
  asked, and the owner of the entry, can be trusted; the signing keys still come from that host.
- **History once declarations are pruned.** Canton then holds no record time for an archived
  declaration, and `anchor.record_time` is the publisher's statement. A first-time reader cannot
  detect a log rebuilt before it started reading.
- **Completeness and timeliness.** A metric the publisher never releases is absent, not zero
  (section 4), and a feed that stops publishing is not a failed check.
- **The reason for a correction.** A revision passes the same checks as any other snapshot
  whatever the cause (section 8).

## 17. Changes to the standard

Every change so far kept `spec_version` `0.3`, including three that change
what a validator accepts (0.12.0, 0.13.0 and 0.14.0). "Package" is the
version of `@fairmint/cadf` that carried the change.

| Date | Package | Change | Who is affected |
| --- | --- | --- | --- |
| 2026-12-10 | 0.11.0 | First public text of 0.3 | |
| 2026-12-11 | 0.12.0 | The list of released declaration packages holds only `cadf-declaration` 0.5.0: 0.1.0 to 0.4.0 are dropped (section 15). The rest is editorial | A feed with a declaration created under 0.1.0 to 0.4.0. A validator accepts only the listed packages and the one discovery pins, so its check of that declaration on Canton now fails. The checks of the public routes are unchanged, and so is a feed anchored only under 0.5.0 |
| 2026-12-17 | 0.13.0 | Every feed keeps a history log: discovery's `history` is always `log` and `log_url` is required, and every archived snapshot carries `log_index`, `history`, `log_proof` and `consistency_proof` (sections 6, 9.1 and 9.4). `keep-active` is gone. New declaration package `cadf-declaration` 0.6.0, not an upgrade of 0.5.0 (section 15) | A feed that kept every declaration active is no longer valid. A feed anchored under 0.5.0 starts a new log under 0.6.0, and its readers drop the heads they recorded |
| 2026-12-21 | 0.14.0 | A second signature algorithm, `ml-dsa-65`, for items and published keys (section 7) | A reader of an earlier text refuses a discovery document that lists an `ml-dsa-65` key. A feed with only Ed25519 keys is unchanged |
| 2026-12-22 | After 0.15.0 | Clarifications of what was already so: whole-string patterns (1), series and asset ids (3.1, 3.4, 10), cadence (3.3), `next_release_not_before` (4.1), when a point is held and what it repeats (4.2, 8), how a point's rule parts apply (4.5), what a feed serves before its first declaration (9), an unknown profile (11). More vectors, whose checks are normative and texts informative (14). The reference validator warns about points that break their release rule | None: no document changes between valid and invalid. A feed that breaks a point's rule now gets warnings |
| 2026-12-22 | 0.16.0 | Clarification: a key id names one public key for the life of the feed, and a reader that keeps state SHOULD refuse another one under it (7) | None: no document changes between valid and invalid. A feed that listed another key under a used id already failed the signatures of its earlier items |
| 2026-12-22 | 0.18.0 | VERIFY, route B: the disclosed contract always names a `synchronizerId`, empty when none is served; a checker that is not on the served synchronizer checks once more without it; and the codes with which Canton 3.4 refuses a wrong blob are listed | None: a check that followed the earlier text was refused by the ledger when the feed served no `synchronizer_id`, or one the checker is not on |
| 2026-12-22 | After 0.18.0 | Clarification: profile pages and the extension registry list the keys in use; a retired key's row is removed (11) | None |
