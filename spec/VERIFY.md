# Verifying a CADF feed

Status: **draft**, for CADF 0.1 ([`SPEC.md`](SPEC.md)).

This page is the verification methodology: what anyone can check about a
CADF feed, what an observer of the declarations can add, and how a reviewer
with access to the publisher's records recomputes a published value. Each
check names the section of the specification it relies on.

| Who | Has | Can check |
| --- | --- | --- |
| Anyone | The feed's public routes | Every item's signature and its inclusion in a snapshot root; every snapshot root rebuilt from the archive; the methodology hash; that each published number obeys its stated release rule ([Check an item](#check-an-item), [Check a snapshot](#check-a-snapshot), [Check the release rules](#check-the-release-rules)) |
| An observer, or the publisher | Ledger API read access as a party that sees the declarations | That each declaration exists, is still active and commits the same root, methodology hash and key ([Check a declaration on Canton](#check-a-declaration-on-canton), route A) |
| Any party on Canton | A party that can submit on a participant connected to the declarations' synchronizer | The same, by exercising the declaration's check choice through explicit disclosure ([Check a declaration on Canton](#check-a-declaration-on-canton), route B) |
| A reviewer | Read access to the publisher's restricted record and source data | That each published value follows from the true values under the rule, and that the true values follow from the source data ([Recompute a value](#recompute-a-value)) |

The reference tool runs every public check and, with `--ledger`, the
declaration check:

```bash
cadf validate <base URL>                          # discovery, each feed's latest page, its items, their archive dates
cadf validate <base URL> --since <cursor>         # also walk each feed from a cursor
cadf validate <base URL> --date 2026-12-31        # also check one archive date (repeatable)
cadf validate <base URL> --feed <feed_id>         # only one feed of the discovery document
cadf validate <base URL> --ledger                 # also check each declaration on Canton, as a reader of it
cadf validate <base URL> --ledger --disclosure    # the same as any party, through explicit disclosure
```

`--ledger` reads the Ledger JSON API URL and credentials from
`CADF_LEDGER_*` environment variables (`cadf validate --help` lists them);
`--disclosure` also needs `CADF_LEDGER_ACT_AS`, the checking party.
The exit code is 0 when every check passes, 1 when any fails and 2 on a
usage error; every problem is reported, not only the first.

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
   and `sig` is a base64 Ed25519 (RFC 8032) signature over them. `sig` and
   the key's `public_key` must be canonical base64 (RFC 4648 section 3.5:
   the unused bits of the last character are zero): reject any other
   encoding, or changing that last character makes a second copy of the
   item that still verifies.
7. **Check the methodology** (section 10). Only for an item whose signature
   verified, so an unsigned item cannot make a verifier request an arbitrary
   URL: fetch `evidence.methodology`;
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
const spki = Buffer.concat([
  Buffer.from("302a300506032b6570032100", "hex"), // DER prefix of a raw Ed25519 public key
  base64(publicKeyB64),
]);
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
[section 15, Reference contract](SPEC.md#15-reference-contract)). There are two
routes. An observer is notified of each declaration on its own ledger stream
and can read it directly (route A). Any other party with a party on Canton
checks it through explicit disclosure (route B), using the feed as its
notification channel: it polls the feed with `If-None-Match` and checks each
new snapshot's declaration.

A reader with no party on Canton can still decode the served
`created_event_blob`, but cannot confirm from it that the contract is on the
ledger or still active; the public checks above do not cover that.

### Route A: as the publisher or an observer

Only parties that see the contract can read it: the publisher and the
observer parties listed in discovery. With Ledger API read access as one of
them, for each snapshot:

1. Fetch the contract by `declaration.contract_id`
   (`/v2/events/events-by-contract-id` on the Ledger JSON API v2).
2. Its template is `Cadf.Declaration:CadfDeclaration` from a package id the
   specification lists, and its signatory is the publisher party from
   discovery. When the archive serves `template_id`, it equals the
   contract's template id.
3. Its `feedId`, `asOf`, `methodologyHash`, `mode`, `merkleRoot`,
   `signingKeyId` and `supersedes` equal the archive's values.
4. It is still active. A publisher never archives a declaration; an archived
   one is a failure to report.
5. The create's update id and record time equal the anchor's `update_id`
   and `record_time`.

### Route B: without being an observer, through explicit disclosure

Any party that can submit commands on a participant connected to the
declaration's synchronizer can check it, with no help from the publisher
beyond what the archive serves. It needs cadf-declaration 0.2.0, which adds
the nonconsuming choice `CadfDeclaration_Check` (section 15):

- The check pins the package id of a released version with the choice,
  today 0.2.0
  (`f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85`).
  By package name alone, the participants would run whichever vetted
  package called `cadf-declaration` they prefer, and the check choice of a
  later or custom upgrade could return other fields than the declaration's.
  The command names the template by package name and sends the package id
  as `packageIdSelectionPreference`: Canton 3.x deprecates the package-id
  form of a command's template id. The response check in step 1 enforces
  the pin. Under smart contract upgrades a declaration created under 0.1.0
  or 0.2.0 is exercised through the pinned package.
- The checker's participant must upload and vet that package, and so must
  the publisher's participant, which confirms every check. A publisher
  whose participant does not vet it cannot be checked this way.
- The archive must serve the declaration's `created_event_blob` (a
  full-mode declaration with restricted items has none). `template_id` and
  `synchronizer_id`, when served, are sent too. The check's package says
  nothing of the package that created the declaration: only a sent
  `templateId`, which the ledger authenticates against the blob, confirms
  that. Without `template_id` the check cannot pass step 2 of route A; read
  the declaration by route A instead.

For each snapshot of the archive, submit one command through the Ledger JSON
API v2 of the checker's participant, as the checking party `<checker>`:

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
    "packageIdSelectionPreference": ["f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85"],
    "disclosedContracts": [
      {
        "contractId": "<declaration.contract_id>",
        "createdEventBlob": "<declaration.created_event_blob>",
        "templateId": "<declaration.template_id, when served>",
        "synchronizerId": "<declaration.synchronizer_id, when served>"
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
(0.2.0, above) in `packageIdSelectionPreference`, whatever the archive
serves. The disclosed contract's `templateId` is the archive's
`template_id`, the package that created the declaration. Leave out the
disclosed contract's `templateId` and `synchronizerId` members the archive
does not serve. Do not set the command's own `synchronizerId`: the served
`synchronizer_id` is where the declaration was created, and routing must be
free to find it if it was reassigned since. Add `userId` to `commands` when the token names no participant user
(an unauthenticated local ledger). The ledger-effects shape is required: a
nonconsuming exercise does not appear in the default (ACS delta) shape.

Then:

1. **Success** (HTTP 200): the transaction holds one `ExercisedEvent` of
   `CadfDeclaration_Check` on the contract, nonconsuming, whose
   `templateId` (the template whose choice ran) is
   `<check package id>:Cadf.Declaration:CadfDeclaration`, and whose
   `exerciseResult` is the declaration. An event naming any other package
   (a participant that ignored the preference) is not a check result:
   report the lookup as failed. The ledger has shown that the
   contract exists, that the blob is its own (the submitting participant
   authenticates the blob against the contract id, and against `templateId`
   when sent) and that it was active when the publisher's participant
   confirmed the check. Compare the result as in route A, step 3: its
   `feedId`, `asOf`, `methodologyHash`, `mode`, `merkleRoot`,
   `signingKeyId` and `supersedes` equal the archive's values, and its
   `publisher` is the publisher party from discovery. When the disclosed
   contract's `templateId` was sent, its package id is one the specification lists or the one
   discovery pins. A publisher creates by package name, so after it upgrades, its earlier
   declarations keep the release that created them. Without it the ledger has not said
   which package created the contract: report the package as not confirmed,
   a failure.
2. **Refusal because of the declaration**: `LOCAL_VERDICT_INACTIVE_CONTRACTS`
   or `CONTRACT_NOT_ACTIVE` (archived), `CONTRACT_NOT_FOUND` (unknown),
   `DISCLOSED_CONTRACT_AUTHENTICATION_FAILED`,
   `CONTRACT_AUTHENTICATION_FAILED` or `INVALID_DISCLOSED_CONTRACT` (the
   blob or template id is not the contract's), or
   `DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH` (the contract is not on
   the served synchronizer). When `synchronizerId` was sent, first check
   once more without it: the declaration may have been reassigned since its
   create. If that passes, it is a success (step 1) with a warning that the
   served synchronizer is stale. Otherwise each is a failure to report: the
   declaration is archived, unknown, or served wrongly. The check cannot
   tell which.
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
   publisher can change that (by vetting 0.2.0); nothing in the feed says
   in advance whether it has. The refusal does not say whose participant
   lacks the package: a checker whose own participant does not vet it gets
   the same refusal, so vet it before checking. Report the declaration as
   not checked, not as a failure, and use route A if you can.
4. **Any other refusal** says nothing about the declaration and is the
   checker's to fix: authentication, the check package not uploaded on the
   checker's participant, `INVALID_PRESCRIBED_SYNCHRONIZER_ID` or
   `NO_SYNCHRONIZER_FOR_SUBMISSION` for another reason (no shared
   synchronizer), a bad request. Report the lookup as failed, fix the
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
a new transaction, and the create stays invisible to the checker.

What a check costs and shows:

- Each check is a ledger transaction. The checker's participant pays its
  traffic; a reader checks new snapshots, not every snapshot on every poll.
- The publisher is an informee of every check: its participant learns which
  party checked which declaration, and when. Observers learn nothing.
- Nothing changes on the ledger: the choice is nonconsuming and creates
  nothing.

`cadf validate <base URL> --ledger --disclosure` runs route B for every
declaration it sees, as the party named by `CADF_LEDGER_ACT_AS`. It reports
outcome 3 as a skipped ("not checked") ledger check, which does not fail
the run, and outcome 4 as a failed lookup (`ledger lookup failed`) naming the
error code.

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
