# Verifying a CADF feed

Status: **draft**, for CADF 0.3 ([`SPEC.md`](SPEC.md)).

This page is the verification methodology: what anyone can check about a
CADF feed, what an observer of the declarations can add, and how a reviewer
with access to the publisher's records recomputes a published value. Each
check names the section of the specification it relies on.

| Who | Has | Can check |
| --- | --- | --- |
| Anyone | The feed's public routes | Every item's signature and its inclusion in a snapshot root; every snapshot root rebuilt from the archive; each snapshot root's entry in the log and the log rebuilt from the log document; the methodology hash; each item's unit, trust, rule, asset, kind and period against its methodology; that each published number obeys the public parts of its stated release rule ([Check an item](#check-an-item), [Check a snapshot](#check-a-snapshot), [Check the log](#check-the-log), [Check the release rules](#check-the-release-rules)) |
| Anyone who recorded earlier heads | Log roots and sizes seen before | That the current log extends every one of them, so no snapshot was dropped, changed or moved since ([Check the log](#check-the-log), step 4) |
| An observer, or the publisher | Ledger API read access as a party that sees the declarations | That the head is active and commits the served log root and size, and that no other active declaration forks the log ([Check a declaration on Canton](#check-a-declaration-on-canton), route A) |
| Any party on Canton | A party that can submit on a participant connected to the declarations' synchronizer | The same for the head, by exercising the declaration's check choice through explicit disclosure, but not the fork check ([Check a declaration on Canton](#check-a-declaration-on-canton), route B) |
| A reviewer | Read access to the publisher's restricted record and source data | That each published value follows from the true values under the rule, and that the true values follow from the source data ([Recompute a value](#recompute-a-value)) |

[SPEC section 16](SPEC.md#16-enforcement-boundary) states what each guarantee rests on and what
no check here can detect.

The reference tool runs every public check of this page and, with
`--ledger`, the declaration check. A check that fails makes the feed fail.
A **warning** does not: it changes neither the exit code nor whether a head
is recorded. Warnings are, among others, the checks a feed could break before
they existed (P1 to P6 of [Check the release rules](#check-the-release-rules)),
the SHOULDs, and what the tool could not check. A message quoted here is the
tool's text; another implementation may word its own.

```bash
cadf validate <base URL>                          # discovery, each feed's latest page, its items, their archive dates
cadf validate <base URL> --since <cursor>         # also walk each feed from a cursor
cadf validate <base URL> --date 2026-12-31        # also check one archive date (repeatable)
cadf validate <base URL> --feed <feed_id>         # only one feed of the discovery document
cadf validate <base URL> --state heads.json       # check the logs against earlier heads; record each head that passed
cadf validate <base URL> --ledger                 # also check the head on Canton, as a reader
cadf validate <base URL> --ledger --disclosure    # the same as any party, through explicit disclosure
```

`--state` names a JSON file of the heads (feed, size, root) the validator
has recorded. Each run checks every feed's log against the heads recorded
for it. The head of a feed that passed
[Check the log](#check-the-log), step 4, then takes the place of its earlier
ones, which its log extends; a feed that did not pass keeps its earlier
heads. An archive that cannot be read holds a head back when it was
asked for with `--date` or the log has an entry of its date. Run it on a
schedule, daily for a daily feed, with the same file: a head the file never
recorded protects nothing.

`--ledger` reads the Ledger JSON API URL and credentials from
`CADF_LEDGER_*` environment variables (`cadf validate --help` lists them);
`--disclosure` also needs `CADF_LEDGER_ACT_AS`, the checking party.
The exit code is 0 when every check passes, 1 when any fails and 2 on a
usage error; every problem is reported, not only the first.

For each snapshot checked, the report also says whether it is anchored on
Canton (`snapshots` in `--json`): **anchored** when its own declaration is
active and matches, or when its entry is in the log of the confirmed head;
**not anchored** when the declaration is archived, unknown or mismatched
and no confirmed head's log commits to it; **couldn't check** without
`--ledger`, or when the ledger check could not tell (a lookup failed and no
confirmed head covers it, or the check package is not vetted).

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
2. **Check the id.** `feed_id` is the feed's, and `item_id` follows section
   3.1 for its `feed_id`, `metric`, `dimensions` and the UTC date of `as_of`.
   An item whose id has a revision suffix names the item it corrects, and no
   other item does (section 8):
   - with a suffix, it has `replaces`:
     `a revision <n> item must name the item it replaces`;
   - without one, it has none: `a revision 1 item replaces nothing`;
   - `replaces` is the id of an earlier revision for the same feed, metric,
     dimensions and date:
     `replaces <id>, which is not an earlier revision of the same metric and date`.
     That it is the latest one needs the archive
     ([Check a snapshot](#check-a-snapshot), step 4).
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
   anchor's `record_time` (once the declaration is archived and pruned, the
   publisher's statement of it: SPEC section 6, History). The signed bytes are
   `ASCII("cadf-item-signature-v0") || 0x00 || canonical(item without "signature")`,
   and `sig` is a base64 signature over them in the algorithm `alg` names:
   `ed25519` (RFC 8032) or `ml-dsa-65` (FIPS 204, pure, empty context). The
   key's `alg` must be the same; fail any other `alg`. `sig` and
   the key's `public_key` must be canonical base64 (RFC 4648 section 3.5:
   the unused bits of the last character are zero): reject any other
   encoding, or changing that last character makes a second copy of the
   item that still verifies. A reader that keeps state remembers the
   `public_key` and `alg` of each key id it accepted an item under. A
   discovery document that lists another one under that id is refused, and
   nothing is concluded from it: a key id never changes its key, and a rotation
   uses a new id. A key's `status` and validity may change, and a key that is no longer
   listed fails only the items it signed.
7. **Check the methodology** (section 10). Only for an item whose signature
   verified, so an unsigned item cannot make a verifier request an arbitrary
   URL: fetch `evidence.methodology`;
   `SHA-256(canonical(methodology))` must equal
   `evidence.methodology_sha256`, its `feed_id` must be the item's feed
   (check this for every feed whose items cite the URL, even one already
   read for another feed):
   `methodology feed_id <x> is not <feed>`. The item's **entry** is the one
   with its `metric` as `key` and the same `dimensions`; when there is none:
   `<metric> with these dimensions is not a metric of methodology <name>`.
   The item states what its entry states:

   | Item | Entry | Text when they differ |
   | --- | --- | --- |
   | `unit` | `unit` | `unit <x> is not the methodology's <y>` |
   | `profile` | `profile` | `profile <x> is not the methodology's <y>` |
   | `trust` | `trust` | `trust <x> is not the methodology's <y>` |
   | `privacy.aggregation` | `aggregation` | `aggregation <x> is not the methodology's <y>` |
   | `release.schedule` | `rule.schedule` | `schedule <x> is not the rule's <y>` |
   | `privacy.suppression` | The names of the rule's parts, in the order of SPEC section 4.3, with `freeze` when the entry or one of its tags is frozen | `privacy.suppression '<x>' is not the methodology rule '<y>'` |
   | `asset` | The entry's `asset`, else the methodology's: every member the same | `asset differs from the methodology's` |

   The methodology itself must validate against
   [`schema/methodology.schema.json`](schema/methodology.schema.json), list
   no key twice with the same dimensions
   (`metric <key> is listed twice with the same dimensions`) and
   pass these checks (SPEC sections 3.3, 4.4 and 10), once per methodology.
   The reference validator reports each failure with the text shown, where
   `<key>` is the entry's metric key:
   - **M1.** Every entry has a `kind`, `point` or `flow`:
     `<key>: kind must be point or flow`. For a profile key, `kind` and
     `unit` equal the profile's:
     `<key>: kind <kind> is not the profile's <kind> (<profile>)` and
     `<key>: unit <unit> is not the profile's <unit> (<profile>)`.
   - **M2.** A flow entry has `series_start`:
     `<key>: a flow needs series_start`; and `never_decrease` `false`, and
     `round_down`, `large_change_holdout` and `max_share` `null`:
     `<key>: <part> is defined on points and must be off on a flow`.
   - **M3.** A `large_change_holdout`'s `threshold_by`, when not `null`,
     names an entry of the same methodology whose `kind` is `point`:
     `<key>: threshold_by names unknown metric <metric>`, or
     `<key>: threshold_by names the flow <metric>`.
8. **Check the kind and period** (SPEC sections 3.3, 4.4 and 8), against the
   methodology entry of step 7. The snapshot date D is the UTC date of
   `as_of`, and its cutoff is `D+1 T00:00:00Z`. The reference validator
   reports each failure with the text shown:
   - **I1.** The item carries `period_start` and `period_end` exactly when the
     entry's `kind` is `flow`, for profile and extension keys alike:
     `<key> is a flow and needs period_start and period_end`, or
     `<key> is a point and must not carry a period`.
   - **I2.** Both boundaries are `YYYY-MM-DDT00:00:00Z` with a real date:
     `period <s>/<e> is not on the UTC-midnight grid`; and `period_start`
     is before `period_end`: `period <s>/<e> is empty or reversed`.
   - **I3.** `period_end` is not after the cutoff:
     `period_end <e> is after the snapshot cutoff <c>`; and `period_start` is
     not before the entry's `series_start` at `T00:00:00Z`:
     `period_start <s> is before series_start <d>`.
   - **I4.** `release.value_as_of` is the date of `period_end` minus one day:
     `value_as_of <d> is not the last day of period <s>/<e>`.
   - **I5.** A correction (an item with `replaces`) has the same
     `period_start` and `period_end` as the item it replaces, from the
     archive of its date: `correction <id> changed the period of <replaced>`.
     A flow correction's `release.released_at` is after the replaced item's:
     `correction <id> was released at <t>, not after <replaced> at <p>`.

   I1 to I4 need only the item and its methodology entry, so a consumer that
   checks items one by one runs them too. When I1 or I2 fails, the later
   checks of the item are not run.
9. **Check the item's root in the log** (section 5.7).
   From the archive for the item's date, take the snapshot whose
   `declaration.contract_id` is the anchor's `contract_id`. The anchor's
   `merkle_root`, `tree_size`, `update_id`, `record_time` and `mode` are the
   declaration's, and the snapshot holds the same item, with the same
   canonical JSON, under its id. Build the entry
   from the item's `feed_id` and `as_of`, the revision in its `item_id`
   (1 without a suffix), and `anchor.merkle_root`, and its leaf
   `SHA-256(0x00 || canonical(entry))`. Fold `log_proof.inclusion_path` from
   that leaf as in step 4: the result must be `log_proof.head_root`, and the
   path's shape that of `declaration.log_index` in a log of
   `log_proof.head_size` entries. `head_size` and `head_root` must be the
   log document's `head.history` (fetch both again if a new head arrived in
   between). The item is then committed by the head, which
   [Check a declaration on Canton](#check-a-declaration-on-canton) confirms.
10. **Check the release block** (SPEC sections 3.3 and 4.1), with D the UTC
    date of `as_of`:
    - `release.value_as_of` is not after D:
      `value_as_of <d> is after the snapshot date <D>`.
    - `release.released_at` and `anchor.record_time` are real instants, which
      the schema's pattern alone does not say (30 February matches it):
      `<member> <t> is not an RFC 3339 UTC timestamp`. The first is not after
      the second:
      `released_at <t> is after the declaration's record_time <r>`.
    - Warning: `as_of` is `D T23:59:59Z`, else
      `as_of <x> is not the end of its day, <D>T23:59:59Z`.
    - Warning: `next_release_not_before` is `null` or after D, else
      `next_release_not_before <x> is not after the snapshot date`. That it
      is `null` exactly while the metric is frozen is
      [P6](#check-the-release-rules).
11. **Check the profile** (SPEC section 11), with the definition of the
    profile version that `profile` names (`profiles/<name>/profile.json`).
    The item's `asset.asset_class` is the profile's. What comes before the
    `/` in `metric` is the profile's name or, for an extension key, a DNS
    name. For a key of the profile: the profile declares it, `unit` is the declared one, a period is
    present exactly when the declared kind is `flow`, every declared
    dimension is present, and no other dimension or value is. In a public
    aggregate profile every item, extension items too, has
    `privacy.visibility` `public`, `privacy.aggregation` `publisher` and a
    `privacy.suppression`, no dimension whose name says it identifies a
    company, register, holder or position, and no asset with the scheme
    `isin`, `cusip` or `cip0056-instrument`, which names one security.
    Warning: a key of the profile with a `sunset` date is not in a snapshot
    after it, else `<metric> was sunset on <date>`.

    The reference validator reads a dimension name as words separated by
    `_`, `.` or `-`, and refuses `company`, `companies`, `issuer`, `issuers`,
    `corp`, `corporation`; `register`, `registers`, `cap_table`, `captable`,
    `registry_entry`; `holder`, `holders`, `investor`, `investors`,
    `stakeholder`, `shareholder`, `owner`; `position`, `positions`,
    `account`, `wallet`, `party` and `contributor`.

    A verifier without that definition cannot do this step. It says so
    (`profile <profile> is not known to this validator; its rules were not checked`),
    as a warning, and does not count the item as having passed it.

    Warning, whatever the profile: an `isin` or `cusip` asset id has the
    form of SPEC section 3.4, else
    `asset id <id> is not an ISIN (12 characters, upper case)` or
    `asset id <id> is not a CUSIP (9 characters, upper case)`. The reference
    validator checks the shape (`^[A-Z]{2}[A-Z0-9]{9}[0-9]$` and
    `^[A-Z0-9*@#]{8}[0-9]$`) and does not compute the check digit.

[`../vectors/items.json`](../vectors/items.json) has an item that fails each
of steps 1, 2, 4 to 8, 10 and 11.

A minimal checker for steps 3, 4 and 6 needs only a SHA-256 and the two signature
algorithms. This one uses Node.js built-ins and nothing else (ML-DSA needs
Node.js 24.6 or later). It skips
strict parsing and the path-shape check (steps 1 and 5), which a conforming
verifier must also do, and stops at the snapshot root (step 9 folds a path
the same way):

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
// Buffer.from accepts any base64; only the canonical encoding of the bytes is valid.
const base64 = (s) => {
  const bytes = Buffer.from(s, "base64");
  if (bytes.toString("base64") !== s) throw new Error(`non-canonical base64: ${s}`);
  return bytes;
};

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
const algorithm = {
  ed25519: { keyBytes: 32, spkiPrefix: "302a300506032b6570032100" },
  "ml-dsa-65": { keyBytes: 1952, spkiPrefix: "308207b2300b0609608648016503040312038207a100" },
}[signature.alg];
if (!algorithm) throw new Error(`unknown algorithm: ${signature.alg}`);
const publicKey = base64(publicKeyB64);
// The two key sizes differ, so this also refuses an item whose alg is not its key's.
if (publicKey.length !== algorithm.keyBytes) throw new Error(`not an ${signature.alg} key`);
const spki = Buffer.concat([Buffer.from(algorithm.spkiPrefix, "hex"), publicKey]);
const signed = Buffer.concat([
  Buffer.from("cadf-item-signature-v0", "ascii"),
  Buffer.from([0]),
  Buffer.from(canon(unsigned), "utf8"),
]);
const sigOk = verify(null, signed, createPublicKey({ key: spki, format: "der", type: "spki" }),
  base64(signature.sig));

console.log(`root ${root} ${rootOk ? "matches" : "DOES NOT MATCH"}`);
console.log(`signature by ${signature.key_id} ${sigOk ? "valid" : "INVALID"}`);
process.exit(rootOk && sigOk ? 0 : 1);
```

Run against the test vectors, every item of
[`../vectors/snapshot.json`](../vectors/snapshot.json) (`served_items[].item`,
with `key.public_key` and `root`) passes, as does the `served_item.item` of
[`../vectors/ml-dsa-65.json`](../vectors/ml-dsa-65.json), and changing any member of an item
fails both checks.

## Check a snapshot

Input: the feed's archive for one date (section 9.4; its
`archive_url_template` from discovery, `/<feed_id>/archive/<date>` in the
reference layout). For each snapshot in it:

1. Validate against [`schema/archive.schema.json`](schema/archive.schema.json).
2. Check every item as above. All of them carry the snapshot's root,
   `tree_size`, contract id, signing key id, methodology hash and `as_of`,
   and the feed's `feed_id`:
   the root commits to every item it holds, so an item of another feed
   fails the snapshot, not only that item.
3. **Rebuild the root.** Compute each item's leaf hash, order the leaves by
   `item_id` ascending by UTF-8 bytes (section 5.3), append the
   `padding_leaves` hashes, and compute the RFC 6962 root with the split of
   section 5.4 (odd leaves are never duplicated). It must equal
   `declaration.merkle_root`, and the leaf count must equal `tree_size`.
   Each item's `leaf_index` must be its position in that order.
4. **Check the revisions** (section 8). The archive's snapshots are
   revisions 1, 2 and so on, in order. Each has at least one item, no
   `item_id` twice, and an `as_of` on the archive's date. Revision 1 has `supersedes` null.
   Each later revision's `supersedes` is the contract id of the revision
   before it (archived or not). It holds only items whose ids end in
   `:r<revision>`, and each of them `replaces` the id of the latest earlier
   revision that has its metric and dimensions (revision 1, when revision 2
   corrected other items). Feed pages list the same pairs in
   `supersessions`.
5. **Full mode** (section 5.6). When `mode` is `full` and the created-event
   blob is served, decode the declaration's `items`: entry `i` is
   `<salt hex>:<hashed text>`, and its leaf hash is the leaf of section 5.2
   computed from those bytes. The root of those leaves must equal
   `merkleRoot`. The blob shows every item to anyone who reads the archive, so
   it is a failure to serve it when an item's `privacy.visibility` is not
   `public`.
6. **The log** (section 5.7). The snapshot serves `declaration.log_index`
   and `declaration.history`. The log document's entry at `log_index` has
   the snapshot's `as_of`, `revision`, `merkle_root` and
   `declaration.contract_id`. The history's `size` is `log_index + 1` and
   its `root` is the root of the log's first `size` entries. `log_proof`
   verifies as in [Check an item](#check-an-item), step 9. When
   `history.previous` is the newest declaration of the log entry at
   `log_index - 1` (the last of its `observer_changes`, else its
   `contract_id`), `consistency_proof` verifies (section 5.7) from the root
   of the log's first `log_index` entries to `history.root`. `previous` is
   `null`, and `consistency_proof` with it, only for the log's first entry
   (`log_index` 0); any other `previous` is a failure.

A snapshot proves which items the publisher committed to and that none was
changed afterwards. On the ledger, it proves when only while its own
declaration's create is readable; after that, only that its root existed by
the head's record time. It does not prove that the numbers are right; that
is [Recompute a value](#recompute-a-value).

## Check the log

Input: a feed listed in discovery, or any feed with heads recorded before
(step 4 fails one that discovery no longer lists), its log document
(`log_url`, section 9.5), and the heads recorded before, if any.

1. Validate each page against [`schema/log.schema.json`](schema/log.schema.json).
   `feed_id` is the feed's. Follow `next_start` (`?start=`) until it is
   absent: each page continues at the index the one before ended, every
   page names the same head (another head: start again; the reference tools
   read a log at most three times), and the pages joined are the document's
   `entries`.
2. **Rebuild the log.** `entries` has `head.history.size` entries, and entry
   i has `log_index` i. Compute each leaf
   `SHA-256(0x00 || canonical({as_of, feed_id, merkle_root, revision}))`
   with the document's `feed_id`, and the root over them (section 5.4). It
   must equal `head.history.root`. An entry's newest declaration is the
   last of its `observer_changes`, else its `contract_id`; no declaration is
   listed twice. The last entry is the head: its newest declaration is
   `head.contract_id`, its `merkle_root` is the head's, and it is `active`.
   `head.history.previous` is the newest declaration of the entry before it
   (`null` only when the log has one entry).
3. **Match the archive.** Every snapshot served for any date checked has the
   entry at its `log_index` (see [Check a snapshot](#check-a-snapshot),
   step 6). A log entry that no archive date serves, or a served snapshot
   that has no entry, is a failure.

   The log also shows what the feed's pages left out (section 9.2). After a
   walk of the pages from `start` to the end, with every item on them valid by
   its schema, take the newest snapshot in the log that the walk, or the feed's
   newest page (the one without `since`), served an item of. The walk served
   every item of that snapshot and of every snapshot
   before it in the log: one that is missing is a failure, or only a warning
   while its snapshot's `record_time` is less than an hour old. Snapshots
   later in the log than any the pages served are never a failure, because a
   server holds a new snapshot back from its pages for a moment. They are a
   warning once the head's `record_time` is more than an hour old.
4. **Check against recorded heads.** For every head recorded for the feed,
   size m and root r: m is at most the current size, and the root of the
   current log's first m entries is r. Rebuilding the prefix is the same
   check as verifying an RFC 9162 consistency proof from (m, r), and needs
   no proof. A mismatch means the publisher rebuilt its history: report it
   as a failure, naming the recorded head. A head of a smaller size than one
   recorded is also a failure: a log never shrinks. So is a feed with a
   recorded head that discovery no longer lists: a feed is never removed
   silently. Only the newest recorded head needs keeping: the log it was
   recorded from extends the earlier ones. A reader that holds (m, r) but not the entries checks the same
   with `<log_url>/consistency?from=m`: its `to` and `head_root` are the
   head's, and its `proof` verifies from r to `head_root` (section 5.7).

   Record the current head (size, root) of a feed only when, for that feed:
   the log rebuilt (steps 1 to 3) and extends every recorded head; the
   ledger check, if run, confirmed the head or reported it not checkable
   ([route B](#route-b-without-being-an-observer-through-explicit-disclosure),
   outcome 3), and did not fail it
   ([Check a declaration on Canton](#check-a-declaration-on-canton)); the
   fork check, if the reader lists active declarations, found no fork; a
   reader that also checks each snapshot's declaration on Canton (step 5
   there) found no failure; every archive read served every log entry of its
   date (step 3), where an archive that cannot be read or fails its schema
   serves none; an archive asked for by date (`--date`) was read; every feed
   page read could be read and its envelope passed (the feed schema with
   `items` replaced by `[]`, then its `feed_id` the feed's and its
   `network`, `publisher.party_id` and `spec_version` discovery's, and its
   `publisher.signing_key_id` listed in discovery; an item failing its
   schema, an entry of `items` that is not an object included, is that
   item's own failure); discovery lists every feed id once and every key id
   once (section 9.1 of the specification: a reader refuses a discovery
   document that repeats one, so no feed of that document records a head), and
   no recorded key id with another key ([Check an item](#check-an-item), step 6);
   every snapshot checked in this read,
   for new items and held ones alike, passed its checks
   ([Check a snapshot](#check-a-snapshot): its log entry, `log_proof` and
   `consistency_proof`, its root rebuilt from the archive, every item of the
   feed); and every copy of an item that the feed served, from its pages or
   its archives, whose own checks passed bound to its snapshot and the log.
   An item's own checks are those of [Check an item](#check-an-item) but the
   binding: its schema, its id and correction (section 8), signature,
   anchor (inclusion path), release block (section 4.1), methodology, kind
   and period (section 3.3), and profile (section 11).
   An item that fails only its own checks (a bad signature or one under an
   unknown key, a methodology that cannot be read) does not hold the head
   back, and neither does an archive that cannot be read for a date with no
   log entry (an item with a made-up `as_of`), or a failure in another feed.
   A long read may be divided into batches of dates, oldest first. Each
   batch is then one read in the sense of this step: when it passes, its
   items are accepted and the current head, that of the whole log, is
   recorded. The first batch that does not pass ends the read: its items and
   those of every later date stay pending.
   When the head is not recorded, no item of the feed checked in this read
   is accepted as verified through it: each stays pending, as when the log
   fails, until a later read records a head.

Only step 4 catches a log rebuilt from scratch: a rebuilt log passes steps 1
to 3 on its own, and once the earlier declarations are pruned Canton holds
nothing older than the head. A consumer has the same check for the items it
holds: an item whose snapshot root is not at its entry in the current log
was dropped or changed.

## Check a declaration on Canton

The declaration is a `CadfDeclaration` contract (section 6 and
[section 15, Reference contract](SPEC.md#15-reference-contract)). Check
the head, once per head. Its log commits to every snapshot of the feed, so
a past snapshot is confirmed on Canton through it
([Check an item](#check-an-item), step 9, then this check). The snapshot's
own declaration is normally archived, and that is not a failure. A
declaration whose entry is not in the head's log is.

There are two routes. An observer is notified of each declaration on its
own ledger stream and can read it directly (route A). Any other party with
a party on Canton checks it through explicit disclosure (route B), using
the feed as its notification channel: it polls the log document with
`If-None-Match` and checks each new head.

A reader with no party on Canton can still decode the served
`created_event_blob`, but cannot confirm from it that the contract is on the
ledger or still active; the public checks above do not cover that.

What the ledger shows once a declaration is archived and its participants
have pruned it:

- Its record time is no longer on the ledger. The head's record time is: the
  snapshot's root existed by then. The item's `anchor.record_time` and
  `update_id` are the publisher's statement, which anyone who read them
  from the ledger earlier can confirm.
- In full mode its items are no longer readable on Canton; the archive still
  serves them.
- Canton alone does not show that no snapshot was dropped or changed: only
  recorded heads do ([Check the log](#check-the-log), step 4).

### Route A: as the publisher or an observer

Only parties that see the contract can read it: the publisher and the
observer parties listed in discovery. With Ledger API read access as one of
them:

1. Fetch the head by the log document's `head.contract_id`
   (`/v2/events/events-by-contract-id` on the Ledger JSON API v2).
2. Its template is `Cadf.Declaration:CadfDeclaration` from a package id the
   specification lists, and its signatory is the publisher party from
   discovery. When the log document serves `head.template_id`, it equals the
   contract's template id.
3. It is active, and its `feedId` is the feed's, and its `merkleRoot` and
   `history` (`size`, `root`, `previous`) equal the log document's
   `head`. Its create's update id and record time (read with
   `/v2/updates/update-by-offset` at the create's offset) equal
   `head.update_id` and `head.record_time`. A head archived since the log
   was read usually means the publisher advanced: read the log again; when
   the new log extends the one read first (step 4 of
   [Check the log](#check-the-log)), check its head instead. When the log
   still names the archived head, the host is behind Canton, and the check of
   the head fails.
   While the participant still holds the archived declaration
   `head.history.previous`, read it too: its `history` must be a prefix of
   the head's log as in step 5 below. `CadfDeclaration_Advance` does not
   check the log's root, so before pruning this is Canton's own evidence
   that the head's log extends the one it replaced. An observer change
   (SPEC section 6) copies a declaration with its `history`: a `previous`
   that is such a copy is found among the entry's `observer_changes`.
4. **Fork check.** List the active declarations the reader sees (the active
   contract set, filtered to the template, the publisher and the `feedId`).
   The head must be the only one (SPEC section 6): any other is a failure,
   an earlier declaration of the head's log the publisher has not archived
   or, when the log does not list it, a fork. Each declaration checked, the
   head included, must
   have an entry in the head's log that lists it (as `contract_id` or among
   `observer_changes`) and commits what it declares: the entry's
   `merkle_root` is its `merkleRoot`, its `as_of` is its `asOf`, and its
   `revision` is its `revision`; when `supersedes` names a declaration,
   that declaration's entry has the same `as_of` and a revision one less.
   The log leaf does not hash the contract id, so only these tie the entry
   to it. A reader that cannot list them, but read `head.history.previous`
   in step 3 and found it still active, reports that as a failure here.
5. For each snapshot checked, read its declaration against the archive:
   its template and signatory as in step 2, against the archive's
   `template_id`; its `feedId`, `asOf`, `methodologyHash`, `mode`,
   `merkleRoot`, `signingKeyId`, `revision`, `supersedes` and `history`
   equal the archive's values; its create's update id and record time equal
   the anchor's `update_id` and `record_time`; and its `history` is a
   prefix of the head's log: its `history.root` is the root of the log's
   first `history.size` entries, and its contract id is that entry's
   `contract_id` or one of its `observer_changes` (an observer change copies
   the declaration; the archive still names the one that anchored the
   snapshot, which is not the newest after the copy). A declaration still
   active must be the head and match it;
   any other found active fails (step 4). Otherwise, archived or replaced
   by an observer change, it passes as covered by the head when its entry
   is in the head's log ([Check an item](#check-an-item), step 9), and it
   is matched while its create is still readable. After pruning
   (`events-by-contract-id` answers `CONTRACT_EVENTS_NOT_FOUND`), report
   its create as not confirmable, not as a failure.

### Route B: without being an observer, through explicit disclosure

Any party that can submit commands on a participant connected to the
declaration's synchronizer can check it, with no help from the publisher
beyond what the feed serves. It checks the head, with the log document's
`head` members. It uses the nonconsuming choice `CadfDeclaration_Check`
(section 15):

- The check pins the package id of the released version, 0.6.0 (its
  package id is in [section 15](SPEC.md#15-reference-contract)). By package
  name alone, the participants would run whichever vetted package called
  `cadf-declaration` they prefer, and the check choice of a custom upgrade
  could return other fields than the declaration's. The command names the
  template by package name and sends the package id as
  `packageIdSelectionPreference`: Canton 3.x deprecates the package-id form
  of a command's template id. The response check in step 1 enforces the
  pin.
- The checker's participant must upload and vet that package, and so must
  the publisher's participant, which confirms every check. A publisher
  whose participant does not vet it cannot be checked this way.
- The feed must serve the declaration's `created_event_blob` (a full-mode
  declaration with restricted items has none). `template_id` and
  `synchronizer_id`, when served, are sent too. The check's package says
  nothing of the package that created the declaration: only a sent
  `templateId`, which the ledger authenticates against the blob, confirms
  that. Without `template_id` the check cannot pass step 2 of route A; read
  the declaration by route A instead.

For each new head, submit one command through the Ledger JSON API v2 of
the checker's participant, as the checking party `<checker>`. Below,
`<declaration>` is the log document's `head`:

```http
POST /v2/commands/submit-and-wait-for-transaction
Authorization: Bearer <token of a user that can act as <checker>>
Content-Type: application/json

{
  "commands": {
    "commands": [
      {
        "ExerciseCommand": {
          "templateId": "#cadf-declaration:Cadf.Declaration:CadfDeclaration",
          "contractId": "<declaration.contract_id>",
          "choice": "CadfDeclaration_Check",
          "choiceArgument": { "checker": "<checker>" }
        }
      }
    ],
    "commandId": "<a new unique id>",
    "actAs": ["<checker>"],
    "packageIdSelectionPreference": ["<check package id>"],
    "disclosedContracts": [
      {
        "contractId": "<declaration.contract_id>",
        "createdEventBlob": "<declaration.created_event_blob>",
        "templateId": "<declaration.template_id, when served>",
        "synchronizerId": "<declaration.synchronizer_id, or \"\" when not served>"
      }
    ]
  },
  "transactionFormat": {
    "eventFormat": {
      "filtersByParty": {
        "<checker>": {
          "cumulative": [
            { "identifierFilter": { "WildcardFilter": { "value": { "includeCreatedEventBlob": false } } } }
          ]
        }
      },
      "verbose": true
    },
    "transactionShape": "TRANSACTION_SHAPE_LEDGER_EFFECTS"
  }
}
```

The exercise names the template by package name and pins the check package
(0.6.0, above) in `packageIdSelectionPreference`, whatever the feed serves.
The disclosed contract's `templateId` is the served `template_id`, the
package that created the declaration; leave it out when the feed does not
serve it. The disclosed contract's `synchronizerId` is always sent, as `""`
when the feed serves none: the endpoint refuses a request without it. Do not
set the command's own `synchronizerId`: the served `synchronizer_id` is
where the declaration was created, and routing must be free to find it if it
was reassigned since. Add `userId` to `commands` when the token names no
participant user (an unauthenticated local ledger). The ledger-effects shape
is required: a nonconsuming exercise does not appear in the default (ACS
delta) shape.

Then:

1. **Success** (HTTP 200): the transaction holds one `ExercisedEvent` of
   `CadfDeclaration_Check` on the contract, nonconsuming, whose `templateId`
   (the template whose choice ran) is
   `<check package id>:Cadf.Declaration:CadfDeclaration`, and whose
   `exerciseResult` is the declaration. An event naming any other package (a
   participant that ignored the preference) is not a check result: report
   the lookup as failed. The ledger has shown that the contract exists, that
   the blob is its own (the submitting participant authenticates the blob
   against the contract id, and against `templateId` when sent) and that it
   was active when the publisher's participant confirmed the check. Compare
   the result as in route A, step 3: its `feedId`, `merkleRoot` and
   `history` equal the log document's, and its `asOf`, `revision` and
   `supersedes` match its entry as in route A, step 4. Its `publisher` is the publisher party from discovery.
   When the disclosed contract's `templateId` was sent, its package id is
   the released one (SPEC section 15) or the one discovery pins. Without it the ledger has not said
   which package created the contract: report the package as not confirmed,
   a failure.
2. **Refusal because of the declaration**: `LOCAL_VERDICT_INACTIVE_CONTRACTS`
   or `CONTRACT_NOT_ACTIVE` (archived), `CONTRACT_NOT_FOUND` (unknown),
   `DISCLOSED_CONTRACT_AUTHENTICATION_FAILED`,
   `CONTRACT_AUTHENTICATION_FAILED`, `INVALID_DISCLOSED_CONTRACT`,
   `INTERPRETATION_UPGRADE_ERROR_AUTHENTICATION_FAILED`,
   `INTERPRETATION_UPGRADE_ERROR_TRANSLATION_FAILED`,
   `INTERPRETATION_UPGRADE_ERROR_VALIDATION_FAILED`, `DAML_FAILURE`, or
   `INVALID_ARGUMENT` with a `cause` that starts with `The submitted request
   has invalid arguments: Mismatch between DisclosedContract.` or `... Unable
   to decode disclosed contract event payload` (the blob or template id is not
   the contract's; Canton 3.4 answers with these last five), or
   `DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH` (the contract is not on
   the served synchronizer). When a `synchronizerId` was served, first check
   once more with `""` in its place: the declaration may have been reassigned since its
   create. Do so too for `INVALID_PRESCRIBED_SYNCHRONIZER_ID` for another reason than
   that of outcome 3: a participant that is not connected to the served synchronizer
   answers with it. If that passes, it is a success (step 1) with a warning that the
   served synchronizer is stale. Otherwise each is a failure to report: the
   declaration is archived, unknown, or served wrongly. The check cannot
   tell which. For the head, fetch the log document again first: a new head
   may have archived it since; when the new log extends the one read first
   (step 4 of [Check the log](#check-the-log)), check its head instead, and
   when the head is unchanged, report the refusal. Route B never checks
   archived declarations: they are confirmed through the head.
3. **The check package is not vetted**: a participant of the check,
   normally the publisher's, does not vet it. Canton 3.x routing checks
   vetting before submission and refuses with a routing code, not a
   package code: `INVALID_PRESCRIBED_SYNCHRONIZER_ID` when the disclosed
   contract names its synchronizer (cause: ``Cannot submit transaction to
   prescribed synchronizer `<id>` because: Some packages are not known to
   all informees ...``), or `NO_SYNCHRONIZER_FOR_SUBMISSION` when it does
   not (cause: `No valid synchronizer for submission found. ...` giving
   the same reason). These codes also cover other routing failures, so
   only that reason counts, and recognizing it is a match on Canton's
   message text, at the start of the `cause`. `PACKAGE_NOT_VETTED_BY_RECIPIENTS`
   comes only when vetting changes while the check is in flight, and
   counts too. The declaration is not checkable by disclosure, and only the
   publisher can change that (by vetting 0.6.0); nothing in the feed says
   in advance whether it has. The refusal does not say whose participant
   lacks the package: a checker whose own participant does not vet it gets
   the same refusal, so vet it before checking. Report the declaration as
   not checked, not as a failure, and use route A if you can.
4. **Any other refusal** says nothing about the declaration and is the
   checker's to fix: authentication, the check package not uploaded on the
   checker's participant, `NO_SYNCHRONIZER_FOR_SUBMISSION` for another
   reason (no shared synchronizer), a bad request. Report the lookup as failed, fix the
   setup and check again.

Classify a refusal by its error code: the `code` member of the JSON API
error body, or, when the body has none, a Canton error id
(`CODE(<category>,<correlation id>)`) at the very start of its `cause`.
Never search the rest of the body for a code: its message and context can
echo request data, such as a synchronizer id that happens to contain one.
The one text match, the unknown-package reason of outcome 3, is read only
from the start of the `cause` of those two routing codes; it has spaces, so
no identifier the request sends can echo it.

Route B does not check the create's update id or record time: the check is
a new transaction, and the create stays invisible to the checker. Nor can it
list the active declarations, so it does not run the fork check of route A:
a non-observer relies on recorded heads ([Check the log](#check-the-log),
step 4).

What a check costs and shows:

- Each check is a ledger transaction. The checker's participant pays its
  traffic; a reader checks each new head once, not every poll.
- The publisher is an informee of every check: its participant learns which
  party checked which declaration, and when. Observers learn nothing.
- Nothing changes on the ledger: the choice is nonconsuming and creates
  nothing.

`cadf validate <base URL> --ledger --disclosure` runs route B for each
feed's head, as the party named by `CADF_LEDGER_ACT_AS`. It reports outcome 3 as
a skipped ("not checked") ledger check, which does not fail the run, and
outcome 4 as a failed lookup (`ledger lookup failed`) naming the error code.

## Check the release rules

Every item names the rule parts that applied to it in
`privacy.suppression` (section 4.3), and the methodology states each part's
parameters. From the public feed alone, for each metric series over
consecutive snapshots, for points and flows alike:

| Part | What must hold in the published items |
| --- | --- |
| Suppression | `privacy.suppression` is exactly the methodology rule's parts in table order, with `freeze` when the metric or one of its tags is frozen |
| `daily` | Every snapshot releases, with the exceptions of the SPEC. A point is held while it is frozen, or when the value or the list of contributors its rule needs is missing (section 4.2), and stays absent until `min_contributors` lets its first release out (section 4.5). A flow is held for a reason of section 4.4 (S5) |
| `quarter_start` | A release happens only in the snapshot for a quarter's last day (31 March, 30 June, 30 September, 31 December) (P3, S4). Every other snapshot repeats the last one (P5, S2) |
| `lag_days-N` | On a release, `release.value_as_of` is the snapshot date minus N days (P2, S3) |
| `round_down-S` | On a release, `value` is a multiple of S, or the last release's value that another part of the rule kept (P1) |
| `never_decrease` | A release's `value` is not below that of the release before it (P4) |
| `freeze` | Nothing is released (P3, S4), and `next_release_not_before` is `null` (P6) |
| First release | A series is absent until its first release, then present in every later snapshot while the snapshot's methodology lists it (S6) |

The suppression is checked per item
([Check an item](#check-an-item), step 7) and the first release by S6 below,
for points and flows alike.

For a point (SPEC sections 4.2 and 4.5), each item is a release or a hold.
An item's **last release** is the newest release of its series on an earlier
date, in its latest revision whose declaration's `record_time` is not after
the item's own. The first of these that applies says what the item is:

- a correction (an item with `replaces`) is a release;
- an item that repeats the `value`, `value_as_of` and `released_at` of its
  last release is a hold, or cannot be told from one. P1 to P5 report nothing
  about it, even when its `value_as_of` is the snapshot date minus
  `lag_days`: a held item reaches that date after a new methodology raised
  `lag_days`;
- on a snapshot its rule releases on, an item whose `value_as_of` is the
  snapshot date minus `lag_days` is a release;
- any other item with the `released_at` or the `value_as_of` of its last
  release is a hold, which must repeat all of it (P5). So is one that repeats
  a release of an earlier date, or its correction, that was recorded only
  after the item: that is not its last release, so the hold breaks P5;
- the rest are releases.

Each is checked under the methodology it cites. `<series>` is the metric,
followed by the canonical JSON of its dimensions when it has any, and `<d>`
is the snapshot date:

| Check | What must hold in the published items |
| --- | --- |
| P1, rounding | Under `round_down-S` a release's `value` is a multiple of S: `point <series> released <v> on <d>, which is not a multiple of <S>`. Not reported when the value and `unit` are those of its last release and the rule has `never_decrease` or `min_contributors`: these keep a value released under an earlier rule. A hold is never checked, for the same reason |
| P2, value date | A release's `value_as_of` is the snapshot date minus `lag_days`: `point <series> released the value of <value_as_of> on <d>, but its rule releases the value of <date>` |
| P3, release day | A release is on a snapshot its rule releases on: `point <series> released on <d> while frozen`; `point <series> released on <d>, which its schedule <s> does not release on`; for a correction, `correction <id> of <series> was published while frozen` and `correction <id> of <series> is on <d>, which its schedule <s> does not release on` |
| P4, never decrease | Under `never_decrease` a release is not below its last release: `point <series> released <v> on <d>, below the <p> released before it, but its rule never decreases`. A correction of D is compared with the last release before D, not with the item it replaces, so it can be lower than that item. Values of another `unit` are not compared (S9 reports the change) |
| P5, hold | A hold repeats `value`, `release.value_as_of` and `release.released_at` of its last release. Not checked when that one was not read (below). Otherwise: `held point <series> does not repeat the latest revision of its last release published before it` |
| P6, next release | `next_release_not_before` is `null` exactly while the metric is frozen: `next_release_not_before is <x>, but the metric is frozen`, or `next_release_not_before is null, but the metric is not frozen` |

The reference validator reports P1 to P6 as **warnings**: a feed that breaks
one still passes.

The feed does not always say which release was an item's last one. It then
has more than one **possible last release**:

- A snapshot is decided a little before it is recorded, so a correction
  recorded shortly before an item may have come too late for it. The latest
  revision recorded not after the item is possible, and so is an earlier one
  when no revision after it was recorded before the snapshot before the item.
  That is revision 1 of the feed's snapshot date before, or for a correction
  the revision before it that has the series.
- An item under the second rule above that the third would call a release may
  be either. For a later item it is possible, and so is the one it repeats.

An item that repeats any of them is under the second rule. One that is under
none of the first three rules, and has the `released_at` or the `value_as_of`
of any of them, is a hold that breaks P5. The exception of P1
applies when the value and `unit` are those of any of them. P4 is reported
only when the value is below every one that has the item's `unit`, and names
the lowest.

An item's last release is known only when every snapshot from that release to
the item was read, with the methodologies that the possible last releases and
the holds between them and the item cite. The methodology of a correction is
not needed, because a correction is always a release. That an item has none is
known only when every snapshot since the feed's first one was read. The
reference validator also takes it as not known after more than 20 dates that
do not decide it and were corrected, or recorded out of order. When it is not known,
the validator leaves out, without a message, the checks that need it:

- an item that repeats a possible last release that was read is still under
  the second rule;
- P4 is left out, and so is P1 under a rule with `never_decrease` or
  `min_contributors`;
- a correction is still checked for P1, P2 and P3;
- an item that the third rule above calls a release may be a hold under a
  raised `lag_days`, also of a correction in an archive not read, whatever
  its `released_at`. It is checked for P1 only when its `lag_days` is 0,
  where that cannot be;
- any other item is taken for a hold, and P5 is left out. Two holds with the
  same `value_as_of` and `released_at` can differ in `value`: a point's
  correction in the archive not read can have the `released_at` of the item
  it replaces;
- P6 needs only the item and its methodology, and is still checked.

[`../vectors/points.json`](../vectors/points.json) has series that
break each check, and series that look as if they do.

For a flow (section 4.4), each item is either a release or a hold. A
validator compares the revision 1 item of each snapshot with the series'
item in the snapshot before it, and reports each failure with the text shown, where
`<series>` is the metric, followed by the canonical JSON of its dimensions
when it has any, and `<s>/<e>` is the item's period:

| Check | What must hold in the published items |
| --- | --- |
| S1, series start | An item is the series' first release when it is in the feed's first snapshot, when its series is absent from every earlier snapshot of the feed (known only when every snapshot since the feed's first one, which the log lists, was read), or when its series is absent from the consecutive snapshot before it although that snapshot's methodology lists it (S6: a released series would be there). Its `period_start` is its `series_start` at `T00:00:00Z`: `flow <series> first released <s>/<e>, not from its series_start <d>`. A series that first appears otherwise may be one a methodology dropped and listed again, whose next release starts at P, not at `series_start`: when its `period_start` is not its `series_start`, it is not checked (below) |
| S2, hold | An item with the previous item's period is a hold. Of that period's release and its corrections (all in the archive of the release's date), take the one whose declaration's `record_time` is the latest not after the hold's own. The hold repeats its `value`, `release.value_as_of` and `release.released_at`. So a hold published before a correction keeps the earlier value, and one published after it repeats the corrected value. Otherwise: `held flow <series> does not repeat the latest revision of <s>/<e> published before it` |
| S2, release | An item with another period is a release and starts at the previous item's `period_end`, with no gap and no overlap. When it does not, and it repeats the previous item's `release.released_at`, it is a hold that moved: `held flow <series> changed its period`; otherwise: `flow <series> released <s>/<e> but the previous period ended <p>`. Its `release.released_at` is not before the previous item's: `flow <series> released <s>/<e> at <t>, before the previous release at <p>` |
| S3, release end | A release's `period_end` is E for its snapshot under its methodology: the start of the day after the value date, which is the snapshot date minus `lag_days`: `flow <series> released <s>/<e> on <d>, but its rule ends that period at <E>` |
| S4, release day | A release is on a snapshot its rule releases on. Never while the metric is frozen: `flow <series> released <s>/<e> on <d> while frozen`. Under `quarter_start`, only on a quarter's last day: `flow <series> released <s>/<e> on <d>, which its schedule quarter_start does not release on`. So a flow's `value_as_of` advances only on a release |
| S5, hold reason | A hold is on a snapshot its rule does not release a new period on: the schedule does not release, the metric is frozen, the rule has a `min_contributors` gate, or E is not after the hold's `period_end` (for example after a new methodology raised `lag_days`). Otherwise: `flow <series> held <s>/<e> on <d>, but its rule releases a period ending <E> on that snapshot` |
| S6, presence | A series, point or flow, that is in a snapshot is in the next one too, unless that snapshot's methodology no longer lists it: `series <series> is missing from the snapshot of <d>`. The next item is then compared with the series' last item read, so a gap behind a missing item is reported too |
| S7, series start kept | Two consecutive items of a flow cite methodology entries with the same `series_start`: `flow <series> changed its series_start from <a> to <b>` |
| S8, corrections | A flow correction corrects a release: the revision 1 item of its date is a release by S2 (its period differs from the series' item in the consecutive snapshot before it) or the series' first release (S1). Ending at E does not make an item a release: after a new methodology raised `lag_days`, a hold can end at E. Otherwise: `correction <id> corrects the held item <replaced>`. When the snapshot before was not read, an item that does not end at E is a hold; one that does is not checked (below). A correction also passes the release rule of the methodology entry it cites: not frozen, `correction <id> of <series> was published while frozen`; on a snapshot its schedule releases on, `correction <id> of <series> is on <d>, which its schedule <s> does not release on`. Its period is the release's (I5), whose end S3 checks |
| S9, kind and unit kept | A series keeps its kind and its unit across methodology versions: a different kind or unit is a new key (SPEC section 3.3). The revision 1 item of a snapshot is compared with the series' last revision 1 item read, of either kind, and a correction with the revision before it on its date: `series <series> changed its kind from <a> to <b>`; `series <series> changed its unit from <a> to <b>` |
| Correction | A correction keeps the period of the item it replaces ([Check an item](#check-an-item), step 8, I5) |
| Rule parts | The methodology sets none of `round_down`, `never_decrease`, `large_change_holdout` and `max_share` on a flow ([Check an item](#check-an-item), step 7, M2) |

These series checks compare consecutive snapshots, so they need both. Two
snapshots are consecutive when the feed has no snapshot between them: the
log lists every snapshot of the feed; without it, only snapshots of
adjacent days are known to be consecutive. A validator that did not read a
snapshot between two it read reports the series as not checked between them,
never as a gap or a failure. S2 needs the archive of the period's release,
which holds every revision of it. The release's date is known when the release
was seen in the run of consecutive snapshots read: compared with the item
before it (S2), or found to be the series' first release (S1). An item that
merely ends at E for its own date may be a hold, so it does not tell the
release's date. Without that archive, a hold is compared only with
the previous item: when it repeats it, nothing is reported; when it does
not, a correction may be in an archive not read, and it is reported as not
checked. The reference validator reports the warning
`series <series> not checked between <d1> and <d2>`, and reports a pass for
the series checks only when it compared at least one pair of flow items and
left nothing unchecked. An item whose period fails I1 or I2 is left to those
checks.

The parts that depend on per-contributor values (`large_change_holdout`,
`max_share`, `min_contributors`, SPEC section 4.5) cannot be checked from public data, because
the contributions are not public. That is what a reviewer checks. On a flow,
`min_contributors` gates the whole period: whether a hold came from it
cannot be told from the feed, so S5 accepts any hold of a gated flow.

## Read flows

A consumer that adds flow amounts follows SPEC section 9.6:

1. Group a series' flow items by `(period_start, period_end)`.
2. For each period, use the `value` of the item with the latest
   `release.released_at`. A hold repeats the `released_at` of the revision it
   repeats, and a correction is released after the item it replaces, so this
   is the latest revision the reader holds, directly or through a hold.
3. Add the amounts of distinct periods only. Never add items by `as_of`.
4. The series covers `[first period_start, last period_end)`. Before it there
   is no data; after it, nothing is released yet. Neither is zero.

## Recompute a value

A reviewer with read access to the publisher's restricted record checks, for
one snapshot date, that every published number follows from the publisher's
data under the stated rule. The reference publisher stores, for every
snapshot and every series, and never recomputes:

| Stored | Step | Used to check |
| --- | --- | --- |
| The true value at the cutoff, the cutoff, and the source's own cutoff; for a flow, the period's start too (its end is the cutoff) | Compute | The source data |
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

1. **Locate the snapshot** by feed, date and revision, confirm its root on
   Canton (through the head),
   and take the methodology whose hash the snapshot carries (served at
   `/methodology/<name>`).
2. **Check the published items against the record.** Each public item's
   hashed form equals the stored hashed form byte for byte, and its `value`
   equals the stored decision's published value.
3. **Replay the decision.** For each series, rebuild the rule's input from
   the record: the stored true value and contributions for the value date
   (`snapshot date − lag_days`; for a flow, over the period the decision
   used), the true value of the holdout's `threshold_by` series in the same
   snapshot, the series' previous release in its latest revision when the
   decision was made, not one corrected since (its published value,
   `value_as_of`, `released_at`, counted contributions and, for a flow, its
   period), and whether the metric was frozen. Run the rule: SPEC section
   4.5 states it step by step for a point and section 4.4 for a flow, and
   [`../vectors/rules.json`](../vectors/rules.json) has inputs and results to
   check an implementation of 4.5 with. With the reference library this is `decideMetric` from the `rules` module, given
   the stored `released_at`. The published value, counted values and
   held-out contributors (SPEC section 4.5) must equal the stored decision. A replay over every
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
