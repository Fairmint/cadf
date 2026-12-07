# Canton Asset Data Feed (CADF) 0.1

Status: **draft**. Version 0.x may change incompatibly between minor
versions. 1.0 freezes the envelope.

A CADF feed is a set of signed metric observations that one publisher (a
Canton party) serves over HTTPS. Each daily snapshot of a feed is committed
on Canton as the Merkle root of its items, so a reader can check any item
it holds against an onchain declaration.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

## 1. Conventions

- **No JSON numbers.** No CADF document (item, feed page, discovery,
  archive, methodology, profile) contains a JSON number. Quantities, counts,
  indexes and parameters are **decimal strings**: an optional `-`, digits
  with no leading zero, and an optional fraction with no trailing zero, no
  exponent and no `+` (`^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$`). `1600000000`,
  `0.3` and `-12.5` are valid; `1e9`, `0.30` and `+1` are not. Booleans and
  `null` are allowed.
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
| Item | One immutable observation of one metric at one time |
| Snapshot | The items of one feed for one UTC day and one revision, committed by one declaration |
| Declaration | The `CadfDeclaration` contract that commits a snapshot's Merkle root on Canton |
| Profile | A versioned vocabulary of metric keys for one asset class (`equity/0.1`) |
| Methodology | The publisher's versioned configuration: which metrics it publishes, from what, under which release rules. Its hash is in every declaration and item |

A profile declares metric keys. The format and this library never
hardcode a metric: a publisher picks metrics from profiles, or uses a
DNS-prefixed extension key such as `example.com/ledger_transactions_count`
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
| `as_of` | yes | The instant the snapshot describes. A daily snapshot for day D uses `D T23:59:59Z`: the state at the end of D (the cutoff is the start of D+1, exclusive) |
| `period_start`, `period_end` | for flows | The interval a flow covers; both or neither |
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
  declares (section 11), and only keys the profile declares are valid.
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
dimensions) does not apply to it: its definition, unit, kind (a point, or a
flow with `period_start` and `period_end`) and dimensions are the ones the
methodology entry that publishes it states, and the methodology hash fixes
them. That profile's **disclosure rules** apply in full: in a public
aggregate profile an extension item is `public`, aggregated at the
`publisher` level, carries a release rule, and never carries a company,
register, holder or position identifier.

A consumer that does not know an extension key MAY ignore its items. An
extension used by two publishers, or requested by a consumer, is proposed
for a profile as a new profile key; the extension key keeps its meaning.

## 4. Release and held values

Every snapshot carries one item for every metric that has been released at
least once. A metric appears from its first release on; before that it is
absent, not zero.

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
| `value_as_of` | The date whose data the value was taken from. Equal to the snapshot date, or earlier with `lag_days` or when held |
| `released_at` | When the publisher released this value (its release decision; earlier than the anchor's `record_time`) |
| `next_release_not_before` | The earliest UTC date on which a snapshot carrying a different value may be published, or `null` when unknown (a frozen metric). For `daily` on a snapshot for day D published on D+1 it is D+2; for `quarter_start` it is the first day of the next quarter |

### 4.2 Held values

On a day the rule does not release, the item **repeats** the last released
`value`, `release.value_as_of` and `release.released_at` unchanged; only
`item_id`, `as_of` and the anchor are new. A flat line with an old
`value_as_of` therefore means "not released since", never "no activity".

A release happens on every snapshot the schedule allows unless the metric is
frozen. On a release day `value_as_of` advances even when a rule part (for
example `never_decrease`) kept the published number unchanged. This keeps
`value_as_of` from revealing that a rule fired. Between releases the item is
held.

A flow (`period_start`, `period_end`) that is held keeps its original period;
its next release covers the whole period since the previous release.

### 4.3 Rule names in `privacy.suppression`

`privacy.suppression` lists the rule parts that applied to the metric, in
the order of the table below, joined by a semicolon and one space. A part with
a parameter is written `name-param`, with the parameter as a decimal. A part
that is off is omitted (and `lag_days-0` is never written).

| Part | Written | Effect |
| --- | --- | --- |
| schedule | `daily` or `quarter_start` | When a release is allowed: every snapshot, or only the snapshot for a quarter's last day |
| lag | `lag_days-N` | The value is for the day N days before the snapshot date |
| rounding | `round_down-S` | The value is rounded down to a multiple of S |
| monotone | `never_decrease` | A lower value keeps the last published one |
| holdout | `large_change_holdout` | A contributor whose change exceeds a threshold keeps counting at its previous value unless it is disclosed |
| concentration | `max_share-F` | A contributor above share F of the total is held out the same way |
| minimum | `min_contributors-N` | A value moves only once changes from at least N distinct contributors have built up |
| freeze | `freeze` | An operator holds the metric at its last released value |

Example: `quarter_start; round_down-100000000; never_decrease; large_change_holdout; max_share-0.3`.
The exact parameters (thresholds per step, exemptions) are in the
methodology, whose hash every item carries.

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

## 6. Declaration and anchor

A snapshot is committed by creating one `CadfDeclaration` contract with the
publisher as signatory:

| Field | Value |
| --- | --- |
| `publisher` | The publisher party |
| `observers` | Optional observer parties |
| `feedId` | `feed_id` |
| `asOf` | The snapshot's `as_of` |
| `specVersion`, `profiles` | For example `0.1` and `["equity/0.1"]` |
| `methodologyHash` | `methodology_sha256` |
| `mode` | `Root` or `Full` |
| `merkleRoot` | The root |
| `items` | Full mode: the entries of section 5.6. Root mode: empty |
| `signingKeyId` | The key that signs the items |
| `supersedes` | The contract id of the declaration this one corrects, or none |

The template is `Cadf.Declaration:CadfDeclaration` in the Daml package
`cadf-declaration`. Version 0.1.0 has package id
`16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d`;
section 15 lists every released version, and a validator accepts only those
package ids. From version 0.2.0 the template has one nonconsuming choice,
`CadfDeclaration_Check`, with which any party can confirm a declaration on
the ledger through explicit disclosure (section 15).

The declaration's command id MUST be deterministic for (feed, date,
revision), so a retried submission cannot create a second declaration. The
reference library uses `cadf-<feed_id>-<date>-r<revision>`.

The publisher MUST NOT archive a declaration. A superseded declaration stays
active beside its correction. A validator reports a declaration that is no
longer active.

Order of operations: compute the root; create the declaration; **stamp**
each item's `evidence.anchor`; sign each completed item. The anchor is:

| Member | Meaning |
| --- | --- |
| `contract_id`, `update_id`, `record_time` | Of the declaration's create |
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
  latest earlier declaration for that date.
- It contains only the corrected items. Each has a new `item_id`
  (`...:<date>:r<revision>`), the same `as_of`, and `replaces` set to the id
  of the item it corrects (the previous revision's id for that metric and
  dimensions).
- The effective items for a date are the revision 1 items, each replaced by
  its latest correction. The superseded items stay served and keep
  verifying against their own declaration.
- A correction passes the same release rule as any other change of the
  metric.
- Feed pages list supersessions at document level (`supersessions`).

## 9. Documents and routes

All routes are public, read-only and cacheable. A publisher serves them
under one base URL, which can serve several feeds. The discovery document,
the methodology versions and the signing keys are the publisher's and are
served once, at the base URL; each feed's pages, Atom feed and archive are
under the feed's own path. The reference layout is:

| Route | Scope | Returns | Schema |
| --- | --- | --- | --- |
| `/.well-known/canton-asset-feed.json` | Publisher | Discovery document, listing every feed | [`discovery.schema.json`](schema/discovery.schema.json) |
| `/methodology/<name>` | Publisher | One methodology version, byte for byte as hashed | [`methodology.schema.json`](schema/methodology.schema.json) |
| `/keys/<key_id>` | Publisher | One signing key (the `signingKey` object of the discovery document) | `common.schema.json#/$defs/signingKey` |
| `/<feed_id>/feed.json` | Feed | A feed page | [`feed.schema.json`](schema/feed.schema.json) |
| `/<feed_id>/feed.atom` | Feed | The same items as Atom 1.0 | Section 9.3 |
| `/<feed_id>/archive/<date>` | Feed | Every snapshot of the feed for that date | [`archive.schema.json`](schema/archive.schema.json) |

Paths are relative to the base URL, for example
`https://feed.example.com/example-equity/feed.json` for the feed
`example-equity` under the base URL `https://feed.example.com`. In this
layout the feed ids `keys` and `methodology` are not used.

A consumer starts from the discovery document and MUST take each feed's
`feed_url`, `atom_url` and `archive_url_template` from it; it MUST NOT
construct them from the base URL or the feed id. The layout above is the
reference layout, which the reference server implements and a publisher
SHOULD follow; a publisher MAY place the feed routes elsewhere, and the
discovery document then says where. The discovery document is always at
`/.well-known/canton-asset-feed.json` under the base URL, and the signing
keys at `/keys/<key_id>` under it. A methodology version is at the URL that
items name in `evidence.methodology`.

### 9.1 Discovery

`/.well-known/canton-asset-feed.json` lists the publisher (party id,
display name, optional CNS name), the network, every feed the base URL
serves (its URLs, profiles, mode, whether it is anchored), every signing key ever used with
its status and validity, the observer parties, and the declaration template
(package name, template, and the package id of the release new declarations are created
under). The pinned id does not exclude other releases: a publisher creates by package name, so
after an upgrade its earlier declarations keep the release that created them, and a validator
accepts any release section 15 lists as well as the pinned one. The discovery URL MAY
also be written to the publisher's CNS entry metadata.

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
| `entry/updated` | `as_of`, or `period_end` for flows |
| `entry/title`, `entry/summary` | Human-readable metric, value, unit, `as_of` and `release.value_as_of` |
| `entry/category` | `asset.asset_class` and `metric` |
| `entry/link rel=alternate` | Methodology URL |
| `entry/content type=application/json` | The full served item, canonical JSON |
| Autodiscovery | `/.well-known/canton-asset-feed.json` |

Verification uses the embedded JSON item, never the Atom text.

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
step 5). A snapshot anchored before they were recorded has neither.

`synchronizer_id` is the creation synchronizer, not necessarily where the
contract is assigned now. A publisher SHOULD NOT reassign a declaration; one
that does serves the synchronizer it is assigned to now. A checker treats the
served value as a hint (VERIFY, route B).

These members are not backward compatible for readers. A reader written
before they were added refuses an archive that carries them, because the
archive schema allows no other declaration member. `spec_version` stays
`0.1` and an archive without them is valid to every reader, so a publisher
MUST NOT serve them until the readers of its feed have upgraded. The
reference publisher and server serve them only when configured to.

The created-event blob of a full-mode declaration is served only when all
its items are public, because the blob carries the items. The archive is
part of conformance: it MUST be kept for the life of the feed.

## 10. Methodology

The methodology file is the publisher's configuration: the feed id, spec
version, default asset, `freeze_tags`, and one entry per published metric
with its key, unit, profile, source key and parameters, dimensions, trust,
aggregation, tags, optional series start date, and its release `rule`
(`schedule`, `lag_days`, `round_down`, `never_decrease`,
`large_change_holdout`, `max_share`, `min_contributors`, `freeze`; every
part is present, `null` or `false` turns it off).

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
units, kinds (point or flow), allowed dimensions and disclosure rules for one
asset class. Every key of a profile is `<profile name>/<name>`; extension
keys are never part of a profile. A published key never changes meaning; a
new meaning is a new key. A profile lists the vocabulary; a publisher
publishes the subset its methodology lists.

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
5. Optionally, confirm on the ledger that the declaration (`contract_id`) is
   active and names the same root, methodology hash and signing key id:
   with Ledger API read access as the publisher or an observer, by reading
   it; or as any party on a participant connected to the same synchronizer,
   by exercising `CadfDeclaration_Check` with the archive's created-event
   blob as a disclosed contract (section 15).

The reference validator runs these checks, and the feed, archive and
declaration checks, against a served feed:

```text
cadf validate <base-url> [--since <cursor>] [--date <YYYY-MM-DD>]... [--ledger [--disclosure]] [--json]
```

It exits 0 when every check passes, 1 when one fails and 2 on a usage error.
`--since start` walks the whole history. `--ledger` adds step 5 as a reader
of the declarations; `--ledger --disclosure` adds it as any party, through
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
| Held values | Repeat value, `value_as_of` and `released_at` of the last release (4.2) |
| Correction ids | Same id with `:r<revision>`, `replaces` names the corrected id (3.1, 8) |
| Numbers | Decimal strings everywhere; no JSON numbers in any document (1) |

## 14. Test vectors

[`../vectors/`](../vectors/) holds canonical JSON cases, Merkle trees of 0
to 9 leaves with every inclusion path, a padded root-mode snapshot with
signed items under a published test key (and non-canonical base64
encodings of its signature and key, to reject), and a correction. A
conforming implementation reproduces all of them.

## 15. Reference contract

The declaration of section 6 is the template `Cadf.Declaration:CadfDeclaration` in the Daml
package `cadf-declaration` (source in [Fairmint/cadf `daml/`](https://github.com/Fairmint/cadf/tree/main/daml), Apache-2.0). It depends only on
`daml-prim` and `daml-stdlib`. Its `ensure` clause refuses a create unless
`feedId` is non-empty, `methodologyHash` and `merkleRoot` are each 64 lowercase hexadecimal
characters, `items` is empty in `Root` mode and non-empty in `Full` mode.

| Version | Daml SDK | LF target | DAR | SHA-256 | Package id |
| --- | --- | --- | --- | --- | --- |
| 0.1.0 | 3.4.11 | 2.1 | `cadf-declaration-0.1.0.dar` | `0484d2771ec92c0c9087550618042b03588def7319b95565e46d8f46b16665c9` | `16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d` |
| 0.2.0 | 3.4.11 | 2.1 | `cadf-declaration-0.2.0.dar` | `905628e18c9c9b6c10a7235d5162993629980b97d78153a46d5767e56f83e457` | `f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85` |

Version 0.1.0 has no choice. Version 0.2.0 adds one and changes nothing else; it is a smart
contract upgrade of 0.1.0, so a declaration created under 0.1.0 can be exercised through 0.2.0:

```daml
nonconsuming choice CadfDeclaration_Check : CadfDeclaration
  with
    checker : Party
  controller checker
  do
    pure this
```

Any party can exercise it as `checker` and gets the declaration's fields back; it creates,
archives and changes nothing. A party that is not a stakeholder can see the contract only
through explicit disclosure: it submits the exercise with the archive's `created_event_blob`
(and, when served, `template_id` and `synchronizer_id`, the latter as a hint) as a disclosed
contract. The exercise pins the package id of a released version with the choice (0.2.0): it
names the template by package name and sends that package id as its package selection
preference (the package-id template id in commands is deprecated in Canton 3.x). The choice that
runs is then the released one above, not whichever vetted package named `cadf-declaration` the
participants prefer; under smart contract upgrades a declaration created under 0.1.0 is
exercised through it. The checker confirms that the exercised event reports that package, which
also catches a participant that ignores the preference. The check's package says nothing of
the package that created the declaration: only a sent `template_id` makes the ledger confirm
that. The
submitting participant checks that the blob authenticates against the contract id, and the
publisher's participant, which confirms as the signatory's, refuses the exercise unless the
declaration is active. A successful check therefore shows that the declaration exists, is
active at that point and holds the returned fields. Each check is a transaction that the
checker's participant pays traffic for; the publisher, an informee, sees which party checked.
The participants of the checker and of the publisher must vet a version with the choice;
observers are not informees of a check.

The build is reproducible: `dpm build` of this source with the SDK above gives these bytes. A
validator recognizes a declaration by these package ids and the template name. A publisher
creates it by package name (`#cadf-declaration`) and template name, so it needs no generated
bindings. Each participant that hosts the publisher or an observer must vet the DAR before the
first declaration; a publisher that wants its declarations checked by disclosure vets 0.2.0, the
package a check names.
