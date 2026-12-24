# Canton Asset Data Feed (CADF) 0.4

Status: **draft**. Before 1.0, any version may change incompatibly, at any
time. Text revised 2026-12-24:
[Changes to the standard](#17-changes-to-the-standard).

A CADF feed is a set of signed metric observations that one publisher (a
Canton party) serves over HTTPS. The publisher decides what to publish and
when. Each snapshot of a feed is committed on Canton as the Merkle root of
its items, so a reader can check any item it holds against an onchain
declaration. Each declaration also commits an append-only log of every
snapshot root of the feed, so one active declaration confirms the feed's
whole history.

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
- **Times** are RFC 3339 UTC with a `Z` suffix (`2026-12-31T23:59:59Z`), and
  MAY have a fraction of a second. **Instants** have none (section 3.1).

## 2. Model

| Term | Meaning |
| --- | --- |
| Publisher | The Canton party that signs declarations and runs the feed |
| Feed | One stream of items, identified by `feed_id` (`^[a-z0-9][a-z0-9._-]{0,127}$`, no colon) |
| Item | One immutable observation of one metric: a point (a level at an instant) or a flow (an amount over a period), section 3.3 |
| Snapshot | The items of one feed at one instant, its `as_of`, in one revision, committed by one declaration |
| Series | The items of one feed with the same `metric` and the same `dimensions` |
| Declaration | The `CadfDeclaration` contract that commits a snapshot's Merkle root on Canton, and the feed's log as of that snapshot |
| Log | The feed's history log: an RFC 6962 tree over one entry per declaration, in creation order (section 5.7) |
| Head | A feed's newest declaration, its only active one: its log commits to every earlier one (section 6) |
| Profile | A versioned vocabulary of metric keys, usually for one asset class (`equity/0.1`) |
| Methodology | The publisher's versioned configuration: which metrics it publishes and how. Its hash is in every declaration and item |

The format never hardcodes a metric: a publisher picks metrics from
profiles, or uses a DNS-prefixed extension key such as
`example.com/ledger_transactions_submitted` (section 3.2).

## 3. Items

An item as served:

| Member | Required | Meaning |
| --- | --- | --- |
| `item_id` | yes | Unique, immutable id (section 3.6). Consumers dedupe on it |
| `feed_id` | yes | The feed |
| `asset` | yes | What the value is about: `id_scheme` and `id` (section 3.4), optional `admin`, `asset_class`, `name` and `symbol` |
| `metric` | yes | Metric key (section 3.2) |
| `profile` | for a profile key | Profile and version, for example `equity/0.1` |
| `value` | yes | Decimal string |
| `unit` | yes | The value's unit: any text of 1 to 64 characters, such as `count`, `usd` or `kg` |
| `as_of` | yes | The instant the snapshot describes (section 3.1) |
| `period_start`, `period_end` | flows only | The period `[period_start, period_end)` the value covers (section 3.3) |
| `dimensions` | yes | Breakdown, string to string; `{}` for none |
| `trust` | yes | `declared` (the publisher's own records), `recomputed` (anyone can recompute from public data) or `proven` (carries a proof) |
| `release` | yes | Which instant the value describes and when it was released (section 4) |
| `privacy` | no | `aggregation` (`publisher`, `asset` or `record`) and `suppression` (the release rule applied, section 4.3) |
| `evidence` | yes | `methodology` (URL), `methodology_sha256`, optional ledger coordinates (`record_time`, `migration_id` as a decimal string, `update_id`, `package_ids`), and `anchor` (section 6) |
| `source` | no | `provider` and `license` when the publisher is not the origin of the data |
| `meta` | no | Members of your own (section 3.7) |
| `replaces` | on a correction | The `item_id` it corrects (section 8) |
| `signature` | yes | `key_id`, `alg` (`ed25519` or `ml-dsa-65`), `sig` (section 7) |

Any other member makes an item invalid. The JSON Schema is
[`schema/item.schema.json`](schema/item.schema.json); `$defs/served` is the
served form (anchored and signed).

### 3.1 Snapshots and time

A publisher publishes a snapshot whenever it wants: every minute, every day,
once a quarter, or only when something changes. It MAY leave time between
two snapshots, of any length.

- An **instant** is a UTC time in whole seconds, `YYYY-MM-DDTHH:MM:SSZ`, so
  one instant has one text. `as_of`, `release.value_as_of`, the period
  boundaries, `series_start` and schedules are instants.
- **`as_of`** is the instant a snapshot describes. Everything before it is
  included and nothing at or after it: a snapshot of all of 31 December has
  `as_of` `2027-01-01T00:00:00Z`.
- `as_of` MUST NOT be after the declaration's record time.
- Another snapshot with the same `as_of` is a correction (section 8).
- A publisher SHOULD publish snapshots in the order of their `as_of`.

A quiet feed and a stopped one look the same. A publisher SHOULD say in
discovery when it publishes (`update_policy`) and, when it can, the longest
silence to expect (`max_interval`), section 9.1.

### 3.2 Metric keys and extensions

A metric key is `<namespace>/<name>`. `<name>` matches `^[a-z0-9][a-z0-9_]*$`.
The namespace says what kind of key it is:

- A **profile key** has a profile name as its namespace (`equity/holders_count`).
  A profile name is one label, `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`, with
  no dot. The profile declares its meaning, unit, kind and dimensions
  (section 11), and only keys the profile declares are valid.
- An **extension key** has a DNS name as its namespace
  (`example.com/cap_tables_count`): two or more labels as above, joined by
  dots, the last starting with a letter. A publisher uses only a DNS name it
  controls, or one whose owner allows it. Extension keys need no approval; a
  publisher MAY register them under `extensions/<dns-name>/` of the
  standard's repository. The methodology entry that publishes the key
  defines it.

Any other namespace makes the key invalid (`example/x` with no profile named
`example`, `Example.com/x`, `example..com/x`).

An extension item MAY name a profile. The profile's vocabulary does not apply
to it, and its disclosure rules do (section 11).

### 3.3 Points and flows

Every metric has a **kind**, `point` or `flow`, stated by the methodology
entry that publishes it. For a profile key it is the profile's.

- A **point** is a level at `value_as_of`, such as the number of holders. A
  point item has no period. Points are never added.
- A **flow** is an amount over a period, such as the shares issued during
  it. A flow item has `period_start` and `period_end`, and its value covers
  `[period_start, period_end)`: the start included, the end excluded. The
  start is before the end, and `release.value_as_of` is the end. Flows are
  additive: the amounts of two adjacent periods add up to the amount of
  their union.

A period starts and ends at any instants. The periods of one series MUST NOT
overlap. They MAY leave a gap: the feed then says nothing about that time,
and a reader MUST NOT take it for zero.

A series keeps its kind and its unit. A different kind or unit is a new key.

A source that sees the boundary of a period only approximately (a counter
read every hour, for example) SHOULD measure each boundary the same way
whether it ends one period or starts the next, so that the values still add
up, and the entry's `description` SHOULD say how.

### 3.4 Asset ids

`asset.id_scheme` says how `asset.id` is read. A publisher uses one of these,
or a scheme of its own (`^[a-z0-9][a-z0-9._/-]*$`):

| `id_scheme` | `id` SHOULD be |
| --- | --- |
| `cip0056-instrument` | The instrument id of the CIP-0056 instrument. `admin`, the instrument's admin party, is then required: the two together identify it |
| `isin` | The ISIN (ISO 6166): 12 characters, upper case, no spaces |
| `cusip` | The CUSIP: 9 characters, upper case, no spaces |
| `registry-scoped` | An id in the publisher's own register, with a prefix it chooses: `<prefix>:<local id>`. It is unique only among that publisher's ids |

A validator MAY warn about an id of another form, and MUST NOT fail it.

An item id does not hold the asset, so a feed that publishes one metric for
several assets tells them apart by a dimension (`instrument`, for example).
Or the publisher serves one feed per asset, all under one base URL.

### 3.5 Trust

`trust` is the publisher's statement of how the value can be checked. It
changes no check of this specification.

### 3.6 Item ids

```text
<feed_id>:<metric>:<dims>:<as_of>[:r<revision>]
```

- `<dims>` is `all` when `dimensions` is empty, otherwise the `name=value`
  pairs sorted by name and joined by `,`. A name matches
  `^[a-z0-9][a-z0-9_.-]*$`. A value is any text that is not empty; in the
  id, every byte of its UTF-8 outside `A-Z a-z 0-9 _ . -` is written `%XX`,
  in upper case.
- `:r<revision>` is present only for revision 2 or higher, that is on a
  correction. `:r1` is invalid.

Example: `example-equity:equity/valuation_usd:all:2027-01-01T00:00:00Z`,
corrected as `example-equity:equity/valuation_usd:all:2027-01-01T00:00:00Z:r2`.

Consumers SHOULD treat `item_id` as opaque; the grammar only guarantees
uniqueness. A publisher MUST NOT serve two different items with the same id.
A flow amount is identified by its series and period, not by its id (section
9.6).

### 3.7 Members of your own

Items, methodology entries and the feeds in discovery MAY carry `meta`: an
object of text values whose names are `<dns-name>/<name>`, with a DNS name
you control (`"example.com/desk": "rates"`). An item carries its methodology
entry's `meta`. A reader ignores what it does not know, and a validator
checks only the form.

## 4. Release and held values

### 4.1 The `release` block

```json
"release": {
  "value_as_of": "2027-01-01T00:00:00Z",
  "released_at": "2027-01-01T00:31:10Z",
  "next_release_not_before": "2027-04-01T00:00:00Z"
}
```

| Member | Meaning |
| --- | --- |
| `value_as_of` | The instant the value describes. Equal to `as_of`, or earlier when the value lags or is held. For a flow, `period_end` |
| `released_at` | When the publisher released this value. Not after the anchor's `record_time` |
| `next_release_not_before` | Optional, for a metric with a schedule: the earliest `as_of` that can hold its next release. It is a hint, not a promise: a correction can come sooner, and a release later |

### 4.2 Held values

A snapshot does not need a new value for every metric. For each metric, the
publisher does one of three things:

- **Release** a new value, with a new `released_at`.
- **Hold**: repeat the last release, with its `value`, `value_as_of`,
  `released_at` and, for a flow, its period. A held value means "not
  released since", never "no change" and never zero.
- **Leave the metric out.** This says nothing about its value, and is never
  a zero.

So data that is missing or late for one metric does not hold up the others.

One release of a series is identified by its `value_as_of`. Every item that
repeats it carries the same value. It changes only through a correction
(section 8), and a hold published after the correction repeats the corrected
value. `value_as_of` never goes back from one snapshot to the next. When a
reader holds several values for one `value_as_of`, the one with the latest
`released_at` is current.

### 4.3 Release rules

A methodology entry MAY have a `rule` that says when and how values are
released. Every part is optional, and a metric with no rule is released as
the publisher likes. A part that is stated MUST be kept:

| Part | Effect |
| --- | --- |
| `schedule` | A new value is released only for an instant on the schedule: `value_as_of` is `from` plus a whole number of `every` |
| `lag` | A new value is released only once it is this old: `value_as_of` is at least `lag` before `as_of` |
| `freeze` | Nothing new is released |
| `round_down`, `never_decrease` | Points only. The value is rounded down to a multiple, or never falls |
| `large_change_holdout`, `max_share`, `min_contributors` | One contributor's change does not show in a total. The first two are for points only |

- `every` is one ISO 8601 unit: `PT15M`, `PT1H`, `P1D`, `P1W`, `P1M`,
  `P3M`, `P1Y`. Months and years are UTC calendar ones, counted from `from`;
  a day the month does not have becomes its last day. `lag` has no months or
  years, and a day is 24 hours.
- A publisher that misses an instant of the schedule can still release it
  later.
- `freeze` also applies to an entry with a tag that the methodology lists in
  `freeze_tags`.
- `series_start`, on the entry itself, is the earliest instant the series
  describes.
- Rounded periods would not add up, and the parts for points are defined on
  levels, so they are invalid on a flow.

[`RULES.md`](RULES.md) defines the parts from `round_down` on exactly. A
publisher can use other ways to protect its data. It MAY state a part of its
own under a DNS-prefixed name (`example.com/noise`), and SHOULD describe it
in the entry's `description`.

`privacy.suppression` names the parts that protect the value, for a person
who reads the item alone. It is the publisher's statement: a reader takes the
rule from the methodology. The reference publisher joins them with `;` and a
space (`round_down-1000; never_decrease`), and writes `none` for none.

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
Binding `as_of` and the revision stops a rebuilt log from moving a root to
another snapshot.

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
| `specVersion`, `profiles` | For example `0.4` and `["equity/0.1"]` |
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
MUST have a command id deterministic for (feed, `as_of`, revision), so a
retried submission cannot create a second declaration; an observer change's
command id is deterministic for the declaration it replaces and the step. The reference
library uses `cadf-<feed_id>-<as_of>-r<revision>`.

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
(section 9.4), it confirms a snapshot through that head, whose log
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
readable on Canton either; the archive still serves them. Canton does not keep any of this for good: whoever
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
the feed serves its items, so the signature has to outlast today's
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
revision** with the same `as_of`:

- It is a new declaration whose `supersedes` names the contract id of the
  latest earlier declaration for that `as_of`. It is appended to the log like
  any declaration: its `history.previous` is the head when it is created,
  which may be another snapshot's declaration, while `supersedes` still names
  the declaration it corrects, which may be archived.
- It contains only the corrected items. Each has a new `item_id` that ends
  in `:r<revision>`, and `replaces` set to the id of the item it corrects
  (the latest earlier revision's id for that metric and dimensions).
- It keeps the `value_as_of` and the period of the item it corrects, and its
  `released_at` is later. A correction changes what was said about an
  instant or a period, never which one it was.
- The effective items of a snapshot are the revision 1 items, each replaced
  by its latest correction. The superseded items stay served and keep
  verifying.
- A held item published before the correction keeps the earlier value. One
  published after it that repeats this release has the corrected value and
  its `released_at` (section 4.2).
- Feed pages list supersessions at document level (`supersessions`).

A metric that a snapshot left out is published in a later snapshot, not by a
correction.

## 9. Documents and routes

All routes are read-only and cacheable. A publisher serves them
under one base URL, which can serve several feeds. The discovery document,
the methodology versions and the signing keys are the publisher's and are
served once, at the base URL; each feed's pages, Atom feed, archive and log
are under the feed's own path. Discovery, feed pages, archives, logs and
methodology files carry `spec_version` `0.4`; a reader refuses any other
version. The reference layout is:

| Route | Scope | Returns | Schema |
| --- | --- | --- | --- |
| `/.well-known/canton-asset-feed.json` | Publisher | Discovery document, listing every feed | [`discovery.schema.json`](schema/discovery.schema.json) |
| `/methodology/<name>` | Publisher | One methodology version, byte for byte as hashed | [`methodology.schema.json`](schema/methodology.schema.json) |
| `/keys/<key_id>` | Publisher | One signing key (the `signingKey` object of the discovery document) | `common.schema.json#/$defs/signingKey` |
| `/<feed_id>/feed.json` | Feed | A feed page | [`feed.schema.json`](schema/feed.schema.json) |
| `/<feed_id>/feed.atom` | Feed | The same items as Atom 1.0 (optional) | Section 9.3 |
| `/<feed_id>/archive/<as_of>` | Feed | The snapshot at that `as_of`, in every revision | [`archive.schema.json`](schema/archive.schema.json) |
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

**When a feed ends.** A publisher SHOULD keep serving every route of a feed
that has ended, with a last word in its `update_policy`. The same holds for a
feed it replaces with another one, for example to move to a new version of
this specification: the new feed has a new `feed_id`, or another publisher
party and base URL.

### 9.1 Discovery

`/.well-known/canton-asset-feed.json` lists the publisher (party id,
display name, optional CNS name), the network (`mainnet`, `testnet`,
`devnet`, `localnet` or another name), every feed the base URL
serves, every signing key ever used with its status and validity, the observer parties, and the declaration template
(package name, template, and the package id of the release new declarations
are created under). The pinned id does not exclude other releases: a
publisher creates by package name, so after an upgrade its earlier
declarations keep the release that created them. A validator accepts
any release section 15 lists, and no other package, whatever discovery
pins: a package's name does not show what its contracts allow. Readers
therefore need a validator that lists a new release before a publisher
uses it. The reference publisher pins 0.6.0. Each `feed_id` and each signing key's `key_id` appears
once in discovery: a reader MUST refuse a document that repeats one, and
records nothing from it.

A feed has its `title`, `mode` and URLs (`feed_url`, `log_url`,
`archive_url_template`, `methodology_url`, optional `atom_url`), and MAY say
more about itself:

| Member | Meaning |
| --- | --- |
| `profiles` | The profiles its items name |
| `update_policy` | When the publisher publishes, in words: "every day after midnight UTC", "when a value changes" |
| `max_interval` | The longest time a reader should expect between two snapshots, such as `P1D`. A publisher that promises none leaves it out |
| `access` | `public` (the default) or `restricted`: whether anyone can read the feed. This specification does not say how a publisher restricts a feed. Everyone who can read a feed can read all of it |
| `meta` | Members of your own (section 3.7) |

These are statements to readers, and a feed that differs from them is not
invalid.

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
  `If-None-Match` gets `304 Not Modified` with no body, so a poll costs
  one request when nothing changed.

### 9.3 Atom mapping

| Atom 1.0 | CADF |
| --- | --- |
| `feed/id`, `feed/title`, `feed/author` | Publisher party id, display name, CNS name |
| `feed/updated` | `generated_at` |
| `entry/id` | `item_id` |
| `entry/updated` | `as_of`, for points and flows alike |
| `entry/title`, `entry/summary` | Human-readable metric, value and unit; for a point, `release.value_as_of`; for a flow, its period |
| `entry/category` | `asset.asset_class`, when there is one, and `metric` |
| `entry/link rel=alternate` | Methodology URL |
| `entry/content type=application/json` | The full served item, canonical JSON |
| Autodiscovery | `/.well-known/canton-asset-feed.json` |

Verification uses the embedded JSON item, never the Atom text. Because
`entry/updated` is `as_of`, entries sort in snapshot order; a held flow is a
new entry with an old period.

### 9.4 Archive

The feed's archive (`archive_url_template` with `{as_of}` replaced,
`/<feed_id>/archive/<as_of>` in the reference layout) returns the snapshot at
that `as_of` in every revision, superseded ones included, in revision order.
A server also accepts an `as_of` whose colons are percent-encoded. Each snapshot has its revision, `as_of`,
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

The archive is part of conformance: it MUST be kept for the life of the feed, and so MUST
every entry of the log. A reader that cannot read one archive still verifies
the others.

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
defaults to and is at most 10000. A reader follows `next_start` until it is absent and joins the
pages: together they hold every entry, `head.history.size` of them. Every
page names the same head; a page with another head means a new head
arrived, and the reader starts again. A `start` at or past the head's size
is refused (400).

From the whole log anyone rebuilds it, checks that its root is
`head.history.root`, and computes any inclusion or consistency proof. The
head's created-event blob is served with it: a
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
`item_id` or `as_of`: holds repeat a period under new ids (section 4.2), and
corrections publish new revisions of it (section 8).

- **One value per period.** Group a series' flow items by period. The
  period's amount is the `value` of its item with the latest
  `release.released_at` (section 4.2).
- **Add distinct periods only.** A reader MUST NOT add a series' items by
  `as_of`: that counts a held period once per snapshot.
- **Gaps are not zero.** Time that no period covers has no stated amount:
  the publisher left it out, has not released it yet, or the reader does not
  hold it.
- **Ranges.** A range that starts or ends inside a period cannot be read
  from the feed: periods are never split.

## 10. Methodology

The methodology file is the publisher's configuration
([`methodology.schema.json`](schema/methodology.schema.json)): its format
version (`cadf_methodology`, `0.3`), its `name`, the `feed_id`, the
`spec_version`, a default `asset`, and one entry per metric the feed
publishes:

| Member | Required | Meaning |
| --- | --- | --- |
| `key`, `kind`, `unit` | yes | The metric key, `point` or `flow`, and the unit |
| `description` | yes | What the metric measures, in words |
| `trust` | yes | As on the item (section 3) |
| `profile` | for a profile key | As on the item |
| `dimensions`, `aggregation`, `source`, `meta` | no | As on the item |
| `asset` | when the file has no default | The entry's own asset |
| `series_start` | no | The earliest instant the series describes |
| `rule` | no | The release rule (section 4.3) |
| `tags`, `source_key`, `source_params` | no | The publisher's own settings |

An entry MUST also satisfy these rules, which a validator checks:

- No two entries have the same key and dimensions, whatever their assets: an
  item could not say which of them it follows.
- For a profile key, `kind` and `unit` are the profile's (section 11).
- A flow has none of the rule parts for points, and a `threshold_by` names a
  point of the same methodology.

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
units, kinds and dimensions, and optionally one `asset_class` that every item
naming the profile has. Every key of a profile is `<profile name>/<name>`;
extension keys are never part of a profile. A published key never changes
meaning; a new meaning is a new key. Before 1.0 a key MAY be retired at any
time; a retired key is never used again. A publisher publishes the subset its
methodology lists.

A profile's **vocabulary** applies to its own keys: the key is declared, the
unit and kind are the declared ones, every dimension the metric declares is
present, and no other dimension is. A dimension with a list of values has one
of them; with an empty list, any.

A profile has one of two kinds:

- **`general`**: the vocabulary is all it checks.
- **`public_aggregate`**: each item is one number over everything the
  publisher operates. These **disclosure rules** apply to every item that
  names the profile, extension items included: `privacy.aggregation` is
  `publisher`, `privacy.suppression` is present, and the asset is not a single
  security (`isin`, `cusip`, `cip0056-instrument`). A validator warns about
  an extension item with a dimension that seems to name a company, register,
  holder or position.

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
   exactly when the kind is `flow`, and `release.value_as_of` is then
   `period_end`.
6. From the archive and the log document: the entry
   built from the item's `feed_id`, `as_of`, revision (from its `item_id`,
   section 3.6) and `anchor.merkle_root` is the entry at the snapshot's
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
cadf validate <base-url> [--since <cursor>] [--as-of <instant>]... [--state <file>] [--ledger [--disclosure]] [--json]
```

It exits 0 when every check passes, 1 when one fails and 2 on a usage
error. `--since start` walks the whole history. `--state` names a file of
recorded heads: each run checks every feed's log against them, and records
the head of each log that verified
([VERIFY, Check the log](VERIFY.md#check-the-log)). `--ledger` adds step 7 as a reader of the
declarations; `--ledger --disclosure` adds it as any party, through
explicit disclosure. The package README lists the `CADF_LEDGER_*`
environment variables they read.

[`VERIFY.md`](VERIFY.md) states every check in full, including the
snapshot, declaration and series checks, and how a reviewer with
access to the publisher's records recomputes a value.

## 13. Decisions this text fixes

| Question | Answer |
| --- | --- |
| Leaf order | `item_id` ascending by UTF-8 bytes; padding last (5.3) |
| Odd leaves | RFC 6962 split at the largest power of two below n; never duplicated (5.4) |
| Snapshots | One per `as_of`, whenever the publisher wants; another one with the same `as_of` is a correction (3.1, 8) |
| `as_of` | Exclusive: what happened before it is included (3.1) |
| Held values | Repeat value, `value_as_of`, `released_at` and period of the last release (4.2) |
| Missing metrics | A snapshot can leave a metric out; that says nothing about its value (4.2) |
| Points and flows | The methodology entry's `kind` decides; a flow item carries `[period_start, period_end)` and its `value_as_of` is `period_end`; a point item has no period (3.3) |
| Periods | Any two instants, start before end; no overlap within a series; a gap is not zero (3.3) |
| Corrections | Keep `value_as_of` and the period; released after what they correct; earlier holds keep the earlier value (8) |
| Atom `updated` | `as_of` for every item (9.3) |
| Reading flows | One value per period, that of its item with the latest `released_at`; add distinct periods only, never by `as_of` (9.6) |
| Retired keys | Never used again (11) |
| Correction ids | Same id with `:r<revision>`, `replaces` names the corrected id (3.6, 8) |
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
vetted), then starts a new log under 0.6.0 from an `as_of` after the last one it anchored under
0.5.0, so no command id (section 6) or archive (section 9.4) is reused. Readers drop the heads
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
check therefore shows that the publisher's participant vouches for this declaration now: it exists,
is active at that point and holds the returned fields. It does not show when the declaration was
created, or that it is the feed's only one (section 16). Each check is a transaction that the checker's participant pays traffic for; the publisher,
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
a declaration directly (contract keys, where Canton has them, are not unique, so they would not
prevent it).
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
| A declaration exists, is signed by the publisher and is active now | Ledger, through the publisher's participant, which confirms for the signatory; a validator sees it only as a reader or any party | [VERIFY, route A and B](VERIFY.md#check-a-declaration-on-canton) |
| A declaration created through `CadfDeclaration_Advance` has the same publisher, feed and observers as the one it follows, and a history one entry longer naming that one as `previous`. The choice archives the declaration it follows, so it has one successor through the choices; `CadfDeclaration_AddObservers` and `CadfDeclaration_RemoveObservers` keep the snapshot and history and only add or only remove observers. A declaration the publisher creates directly passes no such check | Ledger (consuming choices) | Section 15 |
| The head's log root is the root of the feed's snapshot roots in order, and every served snapshot has its entry in it | Validator, rebuilt from the log document and the archive | [VERIFY, Check the log](VERIFY.md#check-the-log), steps 1 to 3 |
| An item is unaltered, in its snapshot root, in the log, signed by a key valid at its anchor time, and under the methodology it names | Validator, from the public routes | Section 12, [VERIFY, Check an item](VERIFY.md#check-an-item) |
| Each item's id (section 3.6), its metric, dimensions, unit, trust, aggregation, asset and source against its methodology entry (section 10), its profile's vocabulary and disclosure rules (section 11), its kind and period against its methodology entry (section 3.3), its release block (section 4.1: `value_as_of` not after `as_of`; `as_of` and `released_at` not after the anchor's `record_time`), and each snapshot's correction chain (section 8) | Validator, per item and snapshot | [VERIFY, Check an item](VERIFY.md#check-an-item) and [Check a snapshot](VERIFY.md#check-a-snapshot) |
| A series agrees with itself over time: one value per release until a correction, no period overlaps another, `value_as_of` never goes back, kind and unit stay | Validator, over the snapshots it read | [VERIFY, Check the series](VERIFY.md#check-the-series), S1 to S5 |
| New releases keep the public parts of their rule (`schedule`, `lag`, `freeze`, `round_down`, `never_decrease`) and `series_start` | Validator, over the snapshots it read | [VERIFY, Check the series](VERIFY.md#check-the-series), S6 and S7 |
| No active declaration of the feed other than the head is visible to the reader (any one fails) | Reader only. An observer sees only the declarations that name it, so only a reader with the publisher's own read access can rule out another one | [VERIFY, route A](VERIFY.md#route-a-as-the-publisher-or-an-observer), step 4 |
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
  Nor does it show whether a flow's source measures period boundaries exactly (section 3.3).
- **Holdouts and other rule inputs.** Whether a contributor was held out, or a threshold met, depends
  on per-contributor values that are not public. A publisher that applies none of them still
  publishes items that pass every public check.
- **Which declarations exist.** The sole signatory can create a declaration, archive one, or start
  a second chain by creating a declaration directly: the ledger checks the link
  from `next` to `previous`, not that a feed has one chain or that the log root is right. A
  reader's fork check sees a second chain while both are active, if the reader sees its
  declarations: an observer sees only those that name it. A validator holding a recorded
  head sees it only when the publisher serves the second chain in place of the first. A
  validator with only the public routes, or an any-party check, sees the one chain it is served. Readers
  that compare the heads they recorded can find two chains that none of them sees alone.
- **What the publisher's participant says.** Canton asks the signatory's participant to confirm, so a
  check of the head rests on it. What a reader can hold against it later is its own record: the
  heads it recorded, and the transactions its own participant stored. A publisher that wants the
  check to rest on more than one operator can host its party on several participants, run
  independently, with a confirmation threshold above one. Checks and publishing then stop when too few
  of them are available.
- **That the host speaks for the party.** A validator takes the publisher's party id and signing
  keys from the discovery document it fetched. Started from a base URL, nothing binds the URL to
  the party, so the consumer pins the base URL, and the party and key it expects, itself. Started
  from a CNS name (section 9.1), the validator and the consumer check that the document's
  publisher is the entry's owner, which binds the host to the party as far as the Scan API they
  asked, and the owner of the entry, can be trusted; the signing keys still come from that host.
- **History once declarations are pruned.** Canton then holds no record time for an archived
  declaration, and `anchor.record_time` is the publisher's statement. A first-time reader cannot
  detect a log rebuilt before it started reading.
- **Completeness and timeliness.** A metric can be missing from a snapshot (section 4.2), and a
  feed that stops publishing is not a failed check. `max_interval` (section 9.1) says when to ask.
- **The reason for a correction.** A revision passes the same checks as any other snapshot
  whatever the cause (section 8).

## 17. Changes to the standard

A change of `spec_version` starts a new feed (section 9). "Package" is the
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
| 2026-12-24 | 0.19.0 | **0.4.** Fewer restrictions. Snapshots at any instant and any frequency: `as_of` is the exclusive instant itself, and ids and archives name it. Periods and value dates at any instant. A snapshot can leave a metric out. Release rules are optional, and a schedule is any interval. Any unit, dimension value, asset scheme and network. New: `meta`, `source` in the methodology, `update_policy`, `max_interval` and `access` in discovery, the `general` profile kind. Dropped: `release.schedule`, `privacy.visibility`, discovery's `anchored` and `history`. The rule parts that change a value moved to [`RULES.md`](RULES.md) | Everyone: a 0.3 reader refuses a 0.4 feed. A publisher starts a new feed. The declaration contract is unchanged |
| 2026-12-24 | 0.20.0 | A validator accepts a declaration only from a release section 15 lists, no longer from another package that discovery pins (9.1), and compares its `specVersion` with discovery's (VERIFY, route A). What a check on Canton shows, and to whom, is stated more exactly (15, 16; VERIFY, Check a declaration on Canton) | A feed whose declarations come from a package of its own: its check on Canton now fails. The checks of the public routes are unchanged |
