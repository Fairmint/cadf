# Verifying a CADF feed

Status: **draft**, for CADF 0.1 ([`SPEC.md`](SPEC.md)).

This page is the verification methodology: what anyone can check about a
CADF feed, what an observer of the declarations can add, and how a reviewer
with access to the publisher's records recomputes a published value. Each
check names the section of the specification it relies on.

| Who | Has | Can check |
| --- | --- | --- |
| Anyone | The feed's public routes | Every item's signature and its inclusion in a snapshot root; every snapshot root rebuilt from the archive; the methodology hash; that each published number obeys its stated release rule ([Check an item](#check-an-item), [Check a snapshot](#check-a-snapshot), [Check the release rules](#check-the-release-rules)) |
| An observer, or the publisher | Ledger API read access as a party that sees the declarations | That each declaration exists, is still active and commits the same root, methodology hash and key ([Check a declaration on Canton](#check-a-declaration-on-canton)) |
| A reviewer | Read access to the publisher's restricted record and source data | That each published value follows from the true values under the rule, and that the true values follow from the source data ([Recompute a value](#recompute-a-value)) |

The reference tool runs every public check and, with `--ledger`, the
declaration check:

```bash
cadf validate <base URL>                          # discovery, each feed's latest page, its items, their archive dates
cadf validate <base URL> --since <cursor>         # also walk each feed from a cursor
cadf validate <base URL> --date 2026-12-31        # also check one archive date (repeatable)
cadf validate <base URL> --feed <feed_id>         # only one feed of the discovery document
cadf validate <base URL> --ledger                 # also check each declaration on Canton
```

`--ledger` reads the Ledger JSON API URL and credentials from
`CADF_LEDGER_*` environment variables (`cadf validate --help` lists them).
The exit code is 0 when every check passes and 1 when any fails; every
problem is reported, not only the first.

The rest of this page states each check precisely, so that it can be done
without the reference tool.

## Check an item

Input: one served item (from the feed's pages, its archive, or the JSON
content of an Atom entry, never its text) and the publisher's signing keys
(`signing_keys` in `/.well-known/canton-asset-feed.json`, or
`/keys/<key_id>`).

1. **Parse strictly.** Reject a duplicate member name and any JSON number
   (section 1). Validate against
   [`schema/item.schema.json`](schema/item.schema.json)`#/$defs/served`.
2. **Check the id.** `item_id` follows section 3.1 for its `feed_id`,
   `metric`, `dimensions` and the UTC date of `as_of`.
3. **Recompute the leaf** (section 5). Remove `signature` and
   `evidence.anchor`; take the UTF-8 bytes of the RFC 8785 canonical JSON of
   what remains; compute
   `SHA-256(0x00 || leaf_salt || bytes)` with `leaf_salt` from the anchor,
   decoded from hex.
4. **Fold the inclusion path** from the leaf up: for a step with `side`
   `right`, `parent = SHA-256(0x01 || current || hash)`; with `left`,
   `parent = SHA-256(0x01 || hash || current)`. The result must equal
   `evidence.anchor.merkle_root`.
5. **Check the path's shape** (section 5.5). The number of steps and their
   sides must be the RFC 6962 audit path for `leaf_index` in a tree of
   `tree_size` leaves, so a valid path cannot be replayed at another
   position.
6. **Verify the signature** (section 7). The key is the one whose `key_id`
   is `signature.key_id`; its `valid_from` and `valid_until` must cover the
   anchor's `record_time`. The signed bytes are
   `ASCII("cadf-item-signature-v0") || 0x00 || canonical(item without "signature")`,
   and `sig` is a base64 Ed25519 (RFC 8032) signature over them.
7. **Check the methodology** (section 10). Fetch `evidence.methodology`;
   `SHA-256(canonical(methodology))` must equal
   `evidence.methodology_sha256`, and the methodology must list the item's
   `metric` with the item's `unit` and `profile`.

A minimal checker for steps 3, 4 and 6 needs only a SHA-256 and an Ed25519
implementation. This one uses Node.js built-ins and nothing else. It skips
strict parsing and the path-shape check (steps 1 and 5), which a conforming
verifier must also do:

```js
// verify-item.mjs <item.json> <public key, base64> [expected root]
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const [itemFile, publicKeyB64, expectedRoot] = process.argv.slice(2);
const item = JSON.parse(readFileSync(itemFile, "utf8"));

// RFC 8785 for documents with no numbers: members sorted by UTF-16 code units.
const canon = (v) =>
  Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : v !== null && typeof v === "object"
    ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`
    : JSON.stringify(v);
const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();

// Leaf: the item without evidence.anchor and signature, salted.
const { signature, ...unsigned } = item;
const { anchor, ...evidence } = unsigned.evidence;
const hashed = Buffer.from(canon({ ...unsigned, evidence }), "utf8");
let node = sha256(Buffer.from([0]), Buffer.from(anchor.leaf_salt, "hex"), hashed);

// Fold the inclusion path from the leaf up.
for (const step of anchor.inclusion_path) {
  const sibling = Buffer.from(step.hash, "hex");
  node = step.side === "right"
    ? sha256(Buffer.from([1]), node, sibling)
    : sha256(Buffer.from([1]), sibling, node);
}
const root = node.toString("hex");
const rootOk = root === anchor.merkle_root && (!expectedRoot || root === expectedRoot);

// Signature over the item without "signature".
const spki = Buffer.concat([
  Buffer.from("302a300506032b6570032100", "hex"), // DER prefix of a raw Ed25519 public key
  Buffer.from(publicKeyB64, "base64"),
]);
const signed = Buffer.concat([
  Buffer.from("cadf-item-signature-v0", "ascii"),
  Buffer.from([0]),
  Buffer.from(canon(unsigned), "utf8"),
]);
const sigOk = verify(null, signed, createPublicKey({ key: spki, format: "der", type: "spki" }),
  Buffer.from(signature.sig, "base64"));

console.log(`root ${root} ${rootOk ? "matches" : "DOES NOT MATCH"}`);
console.log(`signature by ${signature.key_id} ${sigOk ? "valid" : "INVALID"}`);
process.exit(rootOk && sigOk ? 0 : 1);
```

Run against the test vectors, every item of
[`../vectors/snapshot.json`](../vectors/snapshot.json) (`served_items[].item`,
with `key.public_key` and `root`) passes, and changing any member of an item
fails both checks.

## Check a snapshot

Input: the feed's archive for one date (section 9.4; its
`archive_url_template` from discovery, `/<feed_id>/archive/<date>` in the
reference layout). For each snapshot in it:

1. Validate against [`schema/archive.schema.json`](schema/archive.schema.json).
2. Check every item as above. All of them carry the snapshot's root,
   `tree_size`, contract id and signing key id.
3. **Rebuild the root.** Compute each item's leaf hash, order the leaves by
   `item_id` ascending by UTF-8 bytes (section 5.3), append the
   `padding_leaves` hashes, and compute the RFC 6962 root with the split of
   section 5.4 (odd leaves are never duplicated). It must equal
   `declaration.merkle_root`, and the leaf count must equal `tree_size`.
   Each item's `leaf_index` must be its position in that order.
4. **Check the revisions** (section 8). Revision 1 has `supersedes` null.
   Each later revision's `supersedes` is the contract id of the revision
   before it, holds only items whose ids end in `:r<revision>`, and each of
   them `replaces` the previous revision's id for the same metric and
   dimensions. Feed pages list the same pairs in `supersessions`.
5. **Full mode** (section 5.6). When `mode` is `full` and the created-event
   blob is served, decode the declaration's `items`: entry `i` is
   `<salt hex>:<hashed text>`, and its leaf hash is the leaf of section 5.2
   computed from those bytes. The root of those leaves must equal
   `merkleRoot`.

A snapshot proves which items the publisher committed to on that day and
that none was changed afterwards. It does not prove that the numbers are
right; that is [Recompute a value](#recompute-a-value).

## Check a declaration on Canton

The declaration is a `CadfDeclaration` contract (section 6 and
[section 15, Reference contract](SPEC.md#15-reference-contract)). Only parties that see the
contract can read it: the publisher and the observer parties listed in
discovery. With Ledger API read access as one of them, for each snapshot:

1. Fetch the contract by `declaration.contract_id`
   (`/v2/events/events-by-contract-id` on the Ledger JSON API v2).
2. Its template is `Cadf.Declaration:CadfDeclaration` from a package id the
   specification lists, and its signatory is the publisher party from
   discovery.
3. Its `feedId`, `asOf`, `methodologyHash`, `mode`, `merkleRoot`,
   `signingKeyId` and `supersedes` equal the archive's values.
4. It is still active. A publisher never archives a declaration; an archived
   one is a failure to report.
5. The create's update id and record time equal the anchor's `update_id`
   and `record_time`.

A reader without ledger access can still decode the served
`created_event_blob` of a declaration, but cannot confirm from it that the
contract is on the ledger or still active.

## Check the release rules

Every item names the rule parts that applied to it in
`privacy.suppression` (section 4.3), and the methodology states each part's
parameters. From the public feed alone, for each metric series over
consecutive snapshots:

| Part | What must hold in the published items |
| --- | --- |
| Suppression | `privacy.suppression` is exactly the methodology rule's parts in table order, with `freeze` when the metric or one of its tags is frozen |
| `daily` | `release.value_as_of` advances on every snapshot unless the metric is frozen or that day's value could not be computed |
| `quarter_start` | `value` and `release.value_as_of` change only in the snapshot for a quarter's last day (31 March, 30 June, 30 September, 31 December). Every other snapshot repeats them |
| `lag_days-N` | On a release, `release.value_as_of` is the snapshot date minus N days |
| Held values | A held item repeats `value`, `release.value_as_of` and `release.released_at` of the previous release exactly (section 4.2) |
| `round_down-S` | `value` is a multiple of S |
| `never_decrease` | `value` is never lower than the previous published value |
| `freeze` | `value`, `value_as_of` and `released_at` do not change, and `next_release_not_before` is `null` |
| First release | A series is absent until its first release, then present in every later snapshot |

The parts that depend on per-contributor values (`large_change_holdout`,
`max_share`, `min_contributors`) cannot be checked from public data, because
the contributions are not public. That is what a reviewer checks.

## Recompute a value

A reviewer with read access to the publisher's restricted record checks, for
one snapshot date, that every published number follows from the publisher's
data under the stated rule. The reference publisher stores, for every
snapshot and every series, and never recomputes:

| Stored | Step | Used to check |
| --- | --- | --- |
| The true value at the cutoff, the cutoff, and the source's own cutoff | Compute | The source data |
| Each input's label and `SHA-256(canonical(input data))` | Compute | That the reviewer read the same data |
| Each contributor's value and disclosure (`public`, `agreed` or none) | Compute | The per-contributor rule parts |
| The decision: action, reason, outcomes, published value | Decide | The rule |
| Each contributor's counted value, and which contributors were held out by which part | Decide | The next release's starting point |
| The items in their hashed form, salts, leaf order and root | Decide, Commit | The public snapshot |

A frozen series is held whatever its true value, so the reference publisher
does not run its source and decides it with no true value: its record has
no true value, inputs or contributors for that snapshot. The one exception
is a frozen series that a series not frozen reads as its holdout's
`threshold_by`; it is computed and stored as above.

Steps:

1. **Locate the snapshot** by feed, date and revision, and take the
   methodology whose hash the snapshot carries (served at
   `/methodology/<name>`).
2. **Check the published items against the record.** Each public item's
   hashed form equals the stored hashed form byte for byte, and its `value`
   equals the stored decision's published value.
3. **Replay the decision.** For each series, rebuild the rule's input from
   the record: the stored true value and contributions for the value date
   (`snapshot date − lag_days`), the true value of the holdout's
   `threshold_by` series in the same snapshot, the series' previous release
   (its published value, `value_as_of`, `released_at` and counted
   contributions), and whether the metric was frozen. Run the rule. With the
   reference library this is `decideMetric` from the `rules` module, given
   the stored `released_at`. The published value, counted values and
   held-out contributors must equal the stored decision. A replay over every
   date in order checks the whole history.
4. **Recompute the true value from source data.** Run the series' metric
   source, as the methodology names it (`source_key`, `source_params`),
   against the source data as it stood at the stored cutoff. Its value and
   per-contributor values must equal the stored ones, and the SHA-256 of
   each input it read must equal the stored input hash. When a source
   cannot be read as of a past time (for example a record that carries no
   date), compare the input hashes item by item and explain each
   difference; the publisher's methodology says which sources have this
   limit.
5. **Record the result**: date, revision, methodology hash, each series
   with "matches" or the difference found, and who ran it.

A mismatch in step 2 or 3 is a publisher bug. A mismatch in step 4 that the
source's stated limits do not explain is a data error: the publisher
corrects it with a new revision (section 8), which passes the same rule.
