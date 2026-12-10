# Canton Asset Data Feed (CADF) 0.3

Status: **draft**. Version 0.x may change incompatibly between minor
versions. 1.0 freezes the envelope.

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
- **Times** are RFC 3339 UTC with a `Z` suffix (`2026-12-31T23:59:59Z`).
  **Dates** are `YYYY-MM-DD` in UTC.

## 2. Model

| Term | Meaning |
| --- | --- |
| Publisher | The Canton party that signs declarations and runs the feed |
| Feed | One stream of items, identified by `feed_id` (`^[a-z0-9][a-z0-9._-]{0,127}$`, no colon) |
| Item | One immutable observation of one metric at one time: a point (a level at the snapshot's cutoff) or a flow (an amount over a period), section 3.3 |
| Snapshot | The items of one feed for one UTC day and one revision, committed by one declaration |
| Declaration | The `CadfDeclaration` contract that commits a snapshot's Merkle root on Canton, and in a feed with a log, the log as of that snapshot |
| Log | The feed's history log: an RFC 6962 tree over one entry per declaration, in creation order (section 5.7) |
| Head | In a feed with a log, its newest declaration: active, and its log commits to every earlier one (section 6) |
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
| `asset` | yes | `id_scheme` (`cip0056-instrument`, `registry-scoped`, `isin`, `cusip`), `id`, `asset_class`, optional `name`, `symbol` |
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
| `signature` | yes | `key_id`, `alg` (`ed25519`), `sig` (section 7) |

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

**Edges.** A flow's value MUST be the amount for exactly its period, so that
the values of adjacent periods add up to the value of their union. For this
reason a flow is never rounded (section 4.3). When the
source sees a boundary only approximately (for example a counter read every
hour), the methodology entry's `description` MUST state the edge rule, and
the rule MUST measure each boundary the same way whether it ends one period
or starts the next, so the values still add up.

## 4. Release and held values

Every snapshot carries one item for every metric that has been released at
least once and that its methodology still lists, points and flows alike. A
metric appears from its first release on; before that it is absent, not
zero. Sections 4.2 and 4.3 state the rules
for points; section 4.4 states them for flows.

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
| `next_release_not_before` | The earliest UTC date on which a snapshot carrying a different value may be published, or `null` when unknown (a frozen metric). For `daily` on a snapshot for day D published on D+1 it is D+2; for `quarter_start` it is the first day of the next quarter |

### 4.2 Held values

This section is about points. Flows are held as section 4.4 says.

On a day the rule does not release, a point item **repeats** the last
released `value`, `release.value_as_of` and `release.released_at` unchanged;
only `item_id`, `as_of` and the anchor are new. A flat line with an old
`value_as_of` therefore means "not released since", never "no change".

A release happens on every snapshot the schedule allows unless the metric is
frozen. On a release day `value_as_of` advances even when a rule part (for
example `never_decrease`) kept the published number unchanged. This keeps
`value_as_of` from revealing that a rule fired. Between releases the item is
held.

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
  off-ledger. This is the default.
- **Full mode**: the declaration also carries one entry per leaf, in leaf
  order: the salt in hex, a colon, and the hashed bytes as text
  (`<salt>:<canonical item>`; a padding leaf is `<salt>:`). Every observer
  of the contract can then recompute the root from the contract alone.

### 5.7 History log

A feed that keeps a log (section 6, History) has one log. It holds one entry
per declaration the publisher creates for the feed, in creation order:
every snapshot revision, corrections included, and each declaration of a
snapshot split by audience (section 5.6, full mode). An observer change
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
| `supersedes` | The contract id of the declaration this one corrects, or none |
| `history` | In a feed with a log: `size` (log entries, this declaration's included), `root` (the log root, section 5.7) and `previous` (the contract id of the declaration it was created from, none for the feed's first). Otherwise none |

A declaration with a history is entry `size - 1` of its own log, the last
one: its `log_index` is `size - 1`.

The template is `Cadf.Declaration:CadfDeclaration` in the Daml package
`cadf-declaration`; section 15 lists every released version, and a
validator accepts only those package ids. It has four choices:
`CadfDeclaration_Check` (since 0.2.0, nonconsuming), with which any party
can confirm a declaration on the ledger through explicit disclosure;
`CadfDeclaration_Advance` (since 0.3.0, consuming), which archives the
declaration and creates the next one; `CadfDeclaration_Extend` (since
0.4.0), which under 0.4.0 created the next one and left the exercised one
active, and since 0.5.0 archives it as the advance does; and
`CadfDeclaration_ChangeObservers` (since 0.5.0, consuming), which replaces a
declaration by a copy with other observers. A publisher creates and
exercises under 0.5.0.

The command that creates a declaration, directly or through a choice,
MUST have a command id deterministic for (feed, date, revision), so a
retried submission cannot create a second declaration; an observer change's
command id is deterministic for the declaration it replaces and the step. The reference
library uses `cadf-<feed_id>-<date>-r<revision>`.

**History.** Every anchored snapshot MUST stay confirmable on Canton for the
life of the feed: an active declaration of the feed is its declaration, or
carries a log that contains its entry. A feed does this in one of two ways,
which discovery states (`history`, section 9.1):

- **Log** (`log`, RECOMMENDED). Every declaration carries `history`. The
  feed's first declaration is created directly, with size 1 and no
  `previous`; since 0.5.0 the ledger refuses a declaration whose log has
  more than one entry and no `previous` (it cannot refuse a second start of
  size 1; see section 16). Every later one is created by exercising
  `CadfDeclaration_Advance` on the head, with `next` the new declaration,
  whose log is the head's log with one entry more (section 5.7), whose
  `previous` is the head and whose observers are the head's. The advance
  archives the head in the same transaction, so a log has one active
  declaration, its head. Declarations created before the feed moved to a
  log (below), and a head a 0.4.0 extend left active, may also stay
  active.

  Each log MUST extend the one before it. A declaration MUST NOT be
  followed twice, and a publisher MUST NOT create a declaration with a
  history other than the feed's first except by advancing the head (or by
  an observer change of it, below): two declarations that follow one log are a fork, which a validator
  fails. The ledger checks the link, the publisher, the feed, the size and,
  since 0.5.0, the observers, and lets one transaction only archive the
  head; it does not check the log root, which validators rebuild (section
  12), and cannot stop the publisher, its sole signatory, from creating a
  declaration directly. Since 0.5.0 `CadfDeclaration_Extend` does what the
  advance does; a head that a 0.4.0 extend left active beside its successor
  is archived by the publisher.
- **Keep active** (`keep-active`). Every declaration has no history and
  stays active for the life of the feed, as each one's own proof.

**Observer changes.** An exercise shows its created contracts, items
included, to the observers of the exercised declaration, so a declaration
keeps its predecessor's observers, and observers change only through
`CadfDeclaration_ChangeObservers` on the head, which archives it and
creates a copy with the new observers, every other field unchanged,
`history` included. A change either removes observers or adds them. A
publisher that drops one observer and adds another first removes, then
adds in a later transaction, both before the next declaration: the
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
an observer change. A declaration without a history cannot change
observers, so a feed's first declaration with a history keeps the
observers of the declaration it advances; the reference publisher refuses
to plan it otherwise.

A publisher MUST NOT archive a declaration whose snapshot no active
declaration commits to.

A feed moves from keep active to a log once, and a feed with a log never
returns to keep active: its discovery entry MUST NOT say `keep-active`
again, and a reader that recorded a head of its log fails it if it does
(VERIFY, Check the log, step 4). Its first declaration with a history is
created by advancing its newest declaration: the log holds an entry for
every earlier declaration of the feed, in anchoring order, then the new
one. Anchoring order is the record time of each declaration's creating
transaction, then `as_of`, then revision. The ledger holds all three (the
revision as the length of the `supersedes` chain), so anyone can rebuild
the log from Canton alone; publication order (section 9.2) is not on the
ledger and can differ. Every earlier declaration is then committed by the
head, so the publisher MAY archive them, and the reference publisher does,
each by its own command with a command id deterministic for the archived
contract (`cadf-<feed_id>-archive-<contract id prefix>`).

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
visibility rules. A publisher that needs any of this on the ledger for
good, including proof on Canton alone that no snapshot was dropped, keeps
its declarations active.

Order of operations: compute the root and, in a feed with a log, the new
log root; create the declaration (directly, or through a choice on the
head); **stamp** each item's `evidence.anchor`; sign each completed item.
The anchor is:

| Member | Meaning |
| --- | --- |
| `contract_id`, `update_id`, `record_time` | Of the declaration's create. In a feed with a log the declaration is later archived; the anchor still names it |
| `mode` | `root` or `full` |
| `merkle_root` | The root |
| `tree_size` | Number of leaves including padding, decimal string |
| `leaf_index` | This item's leaf index, decimal string |
| `leaf_salt` | This item's salt |
| `inclusion_path` | Section 5.5 |

## 7. Signatures

Every served item carries a detached Ed25519 (RFC 8032) signature:

```text
signing_input = ASCII("cadf-item-signature-v0") || 0x00 || canonical_json(item without "signature")
signature     = { "key_id": <id>, "alg": "ed25519", "sig": base64(Ed25519(key, signing_input)) }
```

The signature covers the completed item, anchor included, so signing
happens after the declaration exists. The leaf excludes both. The ASCII
prefix separates CADF item signatures from any other use of the key.

Public keys are 32-byte raw Ed25519 keys, published in the discovery
document and at `/keys/<key_id>` for the life of the feed, retired keys
included. The signer only needs a `sign(bytes) -> bytes` operation, so a key
service such as a KMS can hold the private key.

Key ids are opaque to verifiers, which look a key up by its exact id. A
publisher SHOULD derive the id from the key itself:

```text
key_id = feed_id || "-ed25519-" || lowercase_hex(SHA-256(public_key))[0:16]
```

where `public_key` is the raw 32-byte key. For example, feed id
`example-equity` and the all-zero 32-byte key (32 bytes of `0x00`) give
`example-equity-ed25519-66687aadf862bd77`. Such an id is public, changes
whenever the key rotates, and says nothing about where the private key is
held. The reference library implements it as `signingKeyIdFor`.

## 8. Corrections

Items and declarations are never changed. A correction is a **new snapshot
revision** for the same date:

- It is a new declaration whose `supersedes` names the contract id of the
  latest earlier declaration for that date. In a feed with a log it is
  appended to the log like any declaration: its `history.previous` is the
  head when it is created, which may be another date's declaration, while
  `supersedes` still names the declaration it corrects, which may be
  archived.
- It contains only the corrected items. Each has a new `item_id`
  (`...:<date>:r<revision>`), the same `as_of`, and `replaces` set to the id
  of the item it corrects (the previous revision's id for that metric and
  dimensions).
- The effective items for a date are the revision 1 items, each replaced by
  its latest correction. The superseded items stay served and keep
  verifying: against their own declaration, and in a feed with a log
  through the head.
- A correction passes the same release rule as any other change of the
  metric.
- Feed pages list supersessions at document level (`supersessions`).

A flow correction (section 4.4):

- corrects the item that released a period, on that item's date. A held
  flow item MUST NOT be corrected;
- carries the period of the item it replaces, unchanged, and its value is
  recomputed over that period. A correction never moves a period boundary;
- has a `release.released_at` after that of the item it replaces;
- leaves earlier holds as they are: holds published before the correction
  keep the earlier value, and holds published after it repeat the
  corrected value and its `released_at`.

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
| `/<feed_id>/log?start=&limit=` | Feed, with a log | The feed's head and a page of log entries | [`log.schema.json`](schema/log.schema.json) |
| `/<feed_id>/log/consistency?from=` | Feed, with a log | A consistency proof from an earlier log size to the head's | [`log.schema.json`](schema/log.schema.json) `$defs/consistency` |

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

### 9.1 Discovery

`/.well-known/canton-asset-feed.json` lists the publisher (party id,
display name, optional CNS name), the network, every feed the base URL
serves (its URLs, profiles, mode, whether it is anchored, and `history`:
`log` or `keep-active`, section 6), every signing key ever used with its
status and validity, the observer parties, and the declaration template
(package name, template, and the package id of the release new declarations
are created under). The pinned id does not exclude other releases: a
publisher creates by package name, so after an upgrade its earlier
declarations keep the release that created them, and a validator accepts
any release section 15 lists as well as the pinned one. The reference
publisher pins 0.5.0. A feed with `history` `log` also has `log_url`, the
URL of its log document (section 9.5); a feed that keeps every declaration
active has none. Each `feed_id` and each signing key's `key_id` appears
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

In a feed with a log, each snapshot also carries:

| Member | Meaning |
| --- | --- |
| `declaration.log_index` | The position of the declaration's entry in the log (section 5.7), decimal string. Never changes |
| `declaration.history` | The declaration's `history` as created: `size`, `root`, and `previous` (a contract id or `null`). `null` for a declaration created without one and committed by a later log (section 6, moving to a log) |
| `log_proof` | The entry's inclusion in the head's log: `head_size`, `head_root` (the head's `history.size` and `history.root` when the document was served) and `inclusion_path` (section 5.5, for `log_index` in a log of `head_size` entries) |
| `consistency_proof` | The consistency proof (section 5.7) from the log of `history.previous` (size `history.size - 1`) to this declaration's log; `null` when the declaration has no history, no `previous`, or a `previous` without a history |

A snapshot of a feed that keeps every declaration active has none of them.
`log_proof` follows the head, so an archive changes with every new head
even when its own snapshots do not: its `ETag` changes then too.

The created-event blob of a full-mode declaration is served only when all
its items are public, because the blob carries the items. The archive is
part of conformance: it MUST be kept for the life of the feed, and so MUST
every entry of the log.

### 9.5 Log

A feed with a log serves its log document at its discovery `log_url`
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

An entry MUST also satisfy these rules, which a validator checks:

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
  as a single-security asset id).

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
6. In a feed with a log, from the archive and the log document: the entry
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
   blob as a disclosed contract (section 15). In a feed with a log that
   declaration is the head: it is active and holds the served log root and
   size, publisher and feed. The item's own declaration being archived is
   then not a failure; an archived declaration whose entry no active
   declaration's log contains is. In a feed that keeps every declaration
   active, it is the item's own declaration (`contract_id`): it is active and
   names the same root, methodology hash and signing key id.

The reference validator runs these checks, and the feed, archive and
declaration checks, against a served feed:

```text
cadf validate <base-url> [--since <cursor>] [--date <YYYY-MM-DD>]... [--state <file>] [--ledger [--disclosure]] [--json]
```

It exits 0 when every check passes, 1 when one fails and 2 on a usage
error. `--since start` walks the whole history. `--state` names a file of
recorded heads: each run checks every feed's log against them, then adds
the head of every feed that passed
[VERIFY, Check the log, step 4](VERIFY.md#check-the-log): an archive that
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
| Held values | Repeat value, `value_as_of` and `released_at` of the last release (4.2); a held flow also repeats its period (4.4) |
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
| Log scope | One log per feed, one entry per declaration in creation order, corrections and audience splits included; observer changes add none (5.7) |
| Consistency proof | RFC 9162 2.1.4, an unsided array of hashes; empty for equal sizes; size 0 invalid (5.7) |
| Archiving | One active declaration per feed through `CadfDeclaration_Advance` (RECOMMENDED), or every declaration kept active; never archive a declaration no active one commits to (6) |
| Observer changes | `CadfDeclaration_ChangeObservers` on the head before the next declaration: removals, then additions in a later transaction; the next declaration keeps the head's observers (6) |
| Finding the head | Discovery `log_url`, then the log document's `head` (9.1, 9.5) |
| Archive log proofs | Inclusion into the current head, served at request time; consistency from the previous declaration's log, fixed (9.4) |

## 14. Test vectors

[`../vectors/`](../vectors/) holds canonical JSON cases, Merkle trees of 0
to 9 leaves with every inclusion path, a padded root-mode snapshot with
signed items under a published test key, points and a held flow among them
(and non-canonical base64 encodings of its signature and key, to reject), a
correction, history logs (entry bytes and leaves, the root and every
inclusion path at each size, every consistency proof between sizes, and logs
and proofs to reject), and flow checks: methodology entries, items and series
of snapshots across methodology versions, valid and invalid, each with the
exact problems [VERIFY](VERIFY.md) reports, and the amounts a reader takes
per period and over ranges (section 9.6) (`flows.json`). A conforming
implementation reproduces all of them.

## 15. Reference contract

The declaration of section 6 is the template `Cadf.Declaration:CadfDeclaration` in the Daml
package `cadf-declaration` (source in [Fairmint/cadf `daml/`](https://github.com/Fairmint/cadf/tree/main/daml), Apache-2.0). It depends only on
`daml-prim` and `daml-stdlib`. Its `ensure` clause refuses a create unless
`feedId` is non-empty, `methodologyHash` and `merkleRoot` are each 64 lowercase hexadecimal
characters, `items` is empty in `Root` mode and non-empty in `Full` mode, and `history` is
none or has a `size` of at least 1 and a `root` of 64 lowercase hexadecimal characters, and since
0.5.0 a `previous` when its `size` is more than 1.

| Version | Daml SDK | LF target | DAR | SHA-256 | Package id |
| --- | --- | --- | --- | --- | --- |
| 0.1.0 | 3.4.11 | 2.1 | `cadf-declaration-0.1.0.dar` | `0484d2771ec92c0c9087550618042b03588def7319b95565e46d8f46b16665c9` | `16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d` |
| 0.2.0 | 3.4.11 | 2.1 | `cadf-declaration-0.2.0.dar` | `905628e18c9c9b6c10a7235d5162993629980b97d78153a46d5767e56f83e457` | `f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85` |
| 0.3.0 | 3.4.11 | 2.1 | `cadf-declaration-0.3.0.dar` | `190fcf59f6a62c13eb3607e4b355b381f7fe363709a2cb8de26e91007939b70b` | `61d7b2fca74e28cdd2c59f4c6c241cd97600e1070d5368d44a279506a991a4b7` |
| 0.4.0 | 3.4.11 | 2.1 | `cadf-declaration-0.4.0.dar` | `90c5f1301712f3f950ed00b85e09821c77dcad4229a07a9de9a943a6dced23fa` | `b35b75fbbb6c24ca9ba3cf04d38ec24e81ef480ea1683165521f1565a75aa32a` |
| 0.5.0 | 3.4.11 | 2.1 | `cadf-declaration-0.5.0.dar` | `24081cd064ee7ae0d2d8c04b743e474e2e1548120d64442a8f2d7630969b5f97` | `2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090` |

0.3.0 was superseded by 0.4.0 before this text listed it: do not vet it. It is listed so that a
validator recognizes a declaration created under it.

Each version is a smart contract upgrade of the one before, so a declaration created under an
earlier version can be exercised through a later one. Version 0.1.0 has no choice. Version 0.2.0
adds the check and changes nothing else:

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
head, or of the archive's declaration in a feed that keeps every declaration active; and, when
served, `template_id` and `synchronizer_id`, the latter as a hint) as a disclosed contract. The
exercise pins the package id of the newest released version with the choice (0.5.0): a declaration
with a history cannot be exercised through 0.2.0, which has no such field. It names the template by
package name and sends that package id as its package selection preference (the package-id template
id in commands is deprecated in Canton 3.x). The choice that runs is then the released one above,
not whichever vetted package named `cadf-declaration` the participants prefer; under smart contract
upgrades a declaration created under any earlier version is exercised through it. The checker
confirms that the exercised event reports that package, which also catches a participant that
ignores the preference. The check's package says nothing of the package that created the
declaration: only a sent `template_id` makes the ledger confirm that. The submitting participant
checks that the blob authenticates against the contract id, and the publisher's participant, which
confirms as the signatory's, refuses the exercise unless the declaration is active. A successful
check therefore shows that the declaration exists, is active at that point and holds the returned
fields. Each check is a transaction that the checker's participant pays traffic for; the publisher,
an informee, sees which party checked. The participants of the checker and of the publisher must vet
the pinned version; observers are not informees of a check.

Version 0.3.0 adds the trailing optional field `history` (type `History`: `size : Int`,
`root : Text`, `previous : Optional (ContractId CadfDeclaration)`), its `ensure` rule, and the
consuming choice `CadfDeclaration_Advance`. Version 0.4.0 adds the nonconsuming choice
`CadfDeclaration_Extend`, which created `next` and left the declaration active. Version 0.5.0
makes the extend archive the declaration in its body (an upgrade cannot change a choice's
consumption), adds the observer check to `assertFollows`, and adds
`CadfDeclaration_ChangeObservers`:

```daml
choice CadfDeclaration_Advance : ContractId CadfDeclaration
  with
    next : CadfDeclaration
  controller publisher
  do
    assertFollows self this next
    create next

nonconsuming choice CadfDeclaration_Extend : ContractId CadfDeclaration
  with
    next : CadfDeclaration
  controller publisher
  do
    assertFollows self this next
    archive self
    create next

choice CadfDeclaration_ChangeObservers : ContractId CadfDeclaration
  with
    newObservers : [Party]
  controller publisher
  do
    assertMsg "only a declaration with a history changes observers" (isSome history)
    assertMsg "an observer change either removes observers or adds them"
      (all (`elem` observers) newObservers || all (`elem` newObservers) observers)
    create this with observers = newObservers
```

`assertFollows` refuses a `next` with another publisher or feed, with no history, with other
observers (since 0.5.0), or whose `history.previous` is not the declaration exercised; when that
declaration has a history, `next`'s `size` must be one more. A declaration without a history can be
followed by a log of any size, which is how a feed moves to a log (section 6). Since 0.5.0 every
choice that follows a declaration archives it, so conflict detection lets it have one successor.
The ledger checks nothing else: not the log root, and not that a feed has one chain, since the
publisher as sole signatory can create a declaration with a history directly (Canton 3.x has no
contract keys that could make a feed's head unique). Validators check the log root (section 12);
only a reader of the declarations sees a second chain (section 16).

The build is reproducible: `dpm build` of this source with the SDK above gives these bytes. A
validator recognizes a declaration by these package ids and the template name. A publisher
creates it by package name (`#cadf-declaration`) and template name, so it needs no generated
bindings. Each participant that hosts the publisher or an observer must vet 0.5.0 before the
first declaration created or exercised under it: an observer is an informee of the advance that
archives a declaration it observes and of the create of the next one. A publisher creates and
exercises with 0.5.0 as its package selection preference, which is also the package a check
names. While 0.4.0 stays vetted, a command that pins it runs its extend, which leaves the
declaration active: once its feeds run on 0.5.0, a publisher unvets 0.4.0 and 0.3.0.

## 16. Enforcement boundary

What each guarantee rests on. "Ledger" is the Daml contract of section 15 as Canton runs it;
"validator" is any implementation of the checks of section 12 and
[`VERIFY.md`](VERIFY.md), the reference validator included; "reader" is a validator run with
Ledger API read access as the publisher or an observer, and "any party" one that checks through
explicit disclosure ([VERIFY, Check a declaration on Canton](VERIFY.md#check-a-declaration-on-canton)).
A guarantee marked publisher trust has no check that can fail.

| Guarantee | Enforced by | Where |
| --- | --- | --- |
| A declaration is well formed: a non-empty `feedId`; `methodologyHash`, `merkleRoot` and any history root 64 lowercase hex characters; `items` non-empty in `Full` mode and empty in `Root` mode; any history `size` at least 1, and a history of more than one entry names its `previous` (since 0.5.0) | Ledger (`ensure`) | Section 15 |
| A declaration exists, is signed by the publisher and is active now | Ledger; a validator sees it only as a reader or any party | [VERIFY, route A and B](VERIFY.md#check-a-declaration-on-canton) |
| A declaration created through `CadfDeclaration_Advance` or `CadfDeclaration_Extend` has the same publisher, feed and (since 0.5.0) observers as the one it follows, a history naming that one as `previous` and, when that one has a history, one entry more. Since 0.5.0 both choices archive the declaration they follow, so it has one successor through the choices; `CadfDeclaration_ChangeObservers` keeps the snapshot and history and only removes or only adds observers. A declaration the publisher creates directly passes no such check | Ledger (`assertFollows`, consuming choices) | Section 15 |
| The head's log root is the root of the feed's snapshot roots in order, and every served snapshot has its entry in it | Validator, rebuilt from the log document and the archive | [VERIFY, Check the log](VERIFY.md#check-the-log), steps 1 to 3 |
| An item is unaltered, in its snapshot root, in the log, signed by a key valid at its anchor time, and under the methodology it names | Validator, from the public routes | Section 12, [VERIFY, Check an item](VERIFY.md#check-an-item) |
| Each item's id (section 3.1), its profile's vocabulary and disclosure rules (section 11), its kind and period against its methodology entry (section 3.3), its release block (section 4.1: `value_as_of` not after the snapshot date, `released_at` not after the anchor's `record_time`), and each snapshot's correction chain (section 8) | Validator, per item and snapshot | [VERIFY, Check an item](VERIFY.md#check-an-item) and [Check a snapshot](VERIFY.md#check-a-snapshot) |
| The public release rule parts (`daily`, `quarter_start`, `lag_days`, `round_down`, `never_decrease`, `freeze`, held values) hold across consecutive snapshots, a released series stays in every later snapshot, and a flow series' periods are contiguous, it is held only for a reason its rule allows, and each hold repeats the latest revision of its period recorded before it | Validator, over a series, for the consecutive snapshots it read | [VERIFY, Check the release rules](VERIFY.md#check-the-release-rules) |
| No other active declaration of the feed forks the head's log | Reader only: only a party that sees the declarations can list the active ones | [VERIFY, route A](VERIFY.md#route-a-as-the-publisher-or-an-observer), step 4 |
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
  a second chain by creating a declaration with a history directly: the ledger checks the link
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
