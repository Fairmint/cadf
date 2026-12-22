/**
 * Writes the CADF test vectors in `vectors/`. Deterministic: salts and the
 * test keys are derived from fixed labels, Ed25519 signatures are
 * deterministic, and ML-DSA-65 is signed in its deterministic variant. Run with `bun scripts/generate-vectors.ts`; the vectors
 * test fails if the checked-in files differ from what the text defines.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type CadfItem,
  canonicalize,
  commitItems,
  consistencyProof,
  ed25519PublicKeyFromSeed,
  ed25519SeedSigner,
  type HashedItem,
  ITEM_SIGNATURE_DOMAIN,
  type ItemSignature,
  inclusionPath,
  type LogEntry,
  leafHash,
  logEntryBytes,
  logInclusionPath,
  logLeafHash,
  logRoot,
  makeItemId,
  merkleRoot,
  mlDsa65PublicKeyFromSeed,
  mlDsa65SeedSigner,
  SPEC_VERSION,
  sha256Hex,
  signItem,
  signingInput,
  signingKeyIdFor,
  stampAnchor,
  toBase64,
  utf8,
} from "../src/core/index.js";
import { DECLARATION_RELEASES } from "../src/internal/protocol.js";
import { methodologyHash } from "../src/publisher/methodology.js";
import type { Methodology } from "../src/publisher/types.js";
import { flowVectors } from "./flow-vectors.js";
import { itemVectors } from "./item-vectors.js";
import { pointVectors } from "./point-vectors.js";
import { ruleVectors } from "./rule-vectors.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const label = (s: string) => sha256Hex(utf8(`cadf-vectors/${s}`));

export const TEST_KEY_ID = "cadf-test-vector-key-0";
export const TEST_KEY_SEED = label("ed25519-test-key-0");

export const ML_DSA_TEST_KEY_SEED = label("ml-dsa-65-test-key-0");

/** The same bytes in base64 with the lowest unused padding bit set: not canonical (RFC 4648 3.5). */
function withPaddingBit(canonical: string): string {
  const at = canonical.replace(/=+$/, "").length - 1;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const index = alphabet.indexOf(canonical[at] ?? "");
  if (index < 0 || !canonical.endsWith("=") || index % 2 === 1)
    throw new Error("expected canonical padded base64");
  return `${canonical.slice(0, at)}${alphabet[index + 1]}${canonical.slice(at + 1)}`;
}

function write(name: string, value: unknown): void {
  writeFileSync(`${root}vectors/${name}`, `${JSON.stringify(value, null, 2)}\n`);
}

/* canonical JSON ---------------------------------------------------- */

function canonicalVectors() {
  const cases: [string, string][] = [
    ["empty object", "{}"],
    ["empty array", "[]"],
    ["literals", '[true,false,null,""]'],
    [
      "member order by UTF-16 code units",
      '{"b":"2","a":"1","\\u20ac":"euro","\\r":"cr","1":"one","é":"e-acute","😀":"emoji","\\ufb33":"hebrew"}',
    ],
    [
      "nested objects and arrays keep array order",
      '{ "z": [ "3", {"y":"b","x":"a"}, [] ], "a": { } }',
    ],
    ["string escapes", '"\\u0000\\u0008\\t\\n\\u000b\\f\\r\\u001f\\"\\\\/\\u007f\\u00e9"'],
    ["decimal strings stay strings", '{"value":"1600000000","share":"0.3","neg":"-12.5"}'],
  ];
  const rejects: [string, string][] = [
    ["integer number", '{"value":1}'],
    ["fractional number", '["1.5"," ",2.5]'],
    ["duplicate member", '{"a":"1","a":"2"}'],
    ["unpaired surrogate", '"\\ud800"'],
    ["trailing comma", '{"a":"1",}'],
    ["unterminated string", '"a'],
    ["raw control character in string", '"a\u0001"'],
    ["unknown escape", '"\\x"'],
    ["short \\u escape", '"\\u12"'],
  ];
  return {
    description:
      "RFC 8785 canonical JSON as CADF uses it: no JSON numbers, no duplicate members, no unpaired surrogates. `input` is JSON text; `canonical` is the expected output text; `canonical_sha256` is SHA-256 of its UTF-8 bytes.",
    cases: cases.map(([name, input]) => {
      const canonical = canonicalize(JSON.parse(input));
      return { name, input, canonical, canonical_sha256: sha256Hex(utf8(canonical)) };
    }),
    rejects: rejects.map(([name, input]) => ({ name, input })),
  };
}

/* Merkle tree ------------------------------------------------------- */

function merkleVectors() {
  const leafInputs = Array.from({ length: 9 }, (_, i) => {
    const salt = label(`merkle/salt/${i}`);
    const data = `leaf-${i}`;
    return { salt, data_utf8: data, leaf_hash: leafHash(salt, utf8(data)) };
  });
  const trees = [];
  for (let n = 0; n <= 9; n++) {
    const leaves = leafInputs.slice(0, n).map((l) => l.leaf_hash);
    trees.push({
      tree_size: String(n),
      root: merkleRoot(leaves),
      paths: leaves.map((_, i) => ({
        leaf_index: String(i),
        inclusion_path: inclusionPath(leaves, i),
      })),
    });
  }
  return {
    description:
      "leaf = SHA-256(0x00 || salt || data); node = SHA-256(0x01 || left || right); a list of n > 1 leaves splits at the largest power of two below n (RFC 6962), no duplication. The empty tree's root is SHA-256(''). Tree n uses the first n leaves. Paths run from the leaf up; `side` is where the sibling sits.",
    leaves: leafInputs,
    padding_leaf: {
      salt: label("merkle/padding/0"),
      leaf_hash: leafHash(label("merkle/padding/0"), new Uint8Array(0)),
    },
    trees,
  };
}

/* Snapshot and correction ------------------------------------------- */

const FEED = "example-equity";
const DATE = "2026-12-31";
const AS_OF = `${DATE}T23:59:59Z`;
const METHODOLOGY_URL = "https://feed.example.com/methodology/example-equity-0.1";

function item(
  methodologySha: string,
  metric: string,
  unit: string,
  value: string,
  release: HashedItem["release"],
  suppression: string,
  revision = 1,
  period?: { period_start: string; period_end: string },
): HashedItem {
  return {
    item_id: makeItemId({ feedId: FEED, metric, date: DATE, revision }),
    feed_id: FEED,
    profile: "equity/0.1",
    asset: { id_scheme: "registry-scoped", id: "example:all-registers", asset_class: "equity" },
    metric,
    value,
    unit,
    as_of: AS_OF,
    ...period,
    dimensions: {},
    trust: "declared",
    release,
    privacy: { visibility: "public", aggregation: "publisher", suppression },
    evidence: { methodology: METHODOLOGY_URL, methodology_sha256: methodologySha },
  };
}

async function snapshotVectors() {
  const methodology = JSON.parse(
    readFileSync(`${root}spec/examples/methodology.json`, "utf8"),
  ) as Methodology;
  const mSha = methodologyHash(methodology);
  const signer = ed25519SeedSigner(TEST_KEY_ID, Buffer.from(TEST_KEY_SEED, "hex"));
  const pub = ed25519PublicKeyFromSeed(Buffer.from(TEST_KEY_SEED, "hex"));
  const releasedAt = "2027-01-01T00:31:10Z";
  const daily = {
    schedule: "daily",
    value_as_of: DATE,
    released_at: releasedAt,
    next_release_not_before: "2027-01-02",
  };
  const quarterly = { ...daily, schedule: "quarter_start", next_release_not_before: "2027-04-01" };
  const items = [
    item(
      mSha,
      "example.com/companies_onboarded_count",
      "count",
      "150",
      daily,
      "daily; never_decrease",
    ),
    item(mSha, "example.com/cap_tables_count", "count", "149", daily, "daily; never_decrease"),
    item(mSha, "example.com/tokenized_securities_count", "count", "1", daily, "daily"),
    item(
      mSha,
      "equity/valuation_usd",
      "usd",
      "1600000000",
      quarterly,
      "quarter_start; round_down-100000000; never_decrease; large_change_holdout; max_share-0.3",
    ),
    item(
      mSha,
      "equity/holders_count",
      "count",
      "12000",
      quarterly,
      "quarter_start; round_down-1000",
    ),
    // A flow released for the snapshot's day: its first period starts at its series_start (SPEC 4.4).
    item(mSha, "equity/shares_issued", "shares", "25000", daily, "daily", 1, {
      period_start: "2026-12-31T00:00:00Z",
      period_end: "2027-01-01T00:00:00Z",
    }),
    // A flow held by its freeze: it repeats the period, value and release of its last release,
    // made on the snapshot for 2026-12-20 with lag_days 2 (SPEC 4.4).
    item(
      mSha,
      "example.com/ledger_transactions_submitted",
      "count",
      "37",
      {
        schedule: "daily",
        value_as_of: "2026-12-18",
        released_at: "2026-12-21T00:31:10Z",
        next_release_not_before: null,
      },
      "daily; lag_days-2; freeze",
      1,
      { period_start: "2026-12-18T00:00:00Z", period_end: "2026-12-19T00:00:00Z" },
    ),
  ];
  const salts = items.map((it) => label(`snapshot/${it.item_id}/salt`));
  const paddingSalts = Array.from({ length: 8 - items.length }, (_, i) =>
    label(`snapshot/${DATE}/padding/${i}`),
  );
  const commitment = commitItems(
    items.map((it, i) => ({ item: it, salt: salts[i] as string })),
    paddingSalts,
  );
  const declaration = {
    contract_id: `00${label("snapshot/contract-id/r1")}`,
    update_id: `1220${label("snapshot/update-id/r1")}`,
    record_time: "2027-01-01T00:31:40Z",
    mode: "root" as const,
  };
  const served: CadfItem[] = [];
  for (const leaf of commitment.leaves) {
    const it = items.find((x) => x.item_id === leaf.item_id) as HashedItem;
    served.push(await signItem(stampAnchor(it, declaration, commitment), signer));
  }

  // Correction: revision 2 of the same date restates one item.
  const original = items[0] as HashedItem;
  const corrected = item(
    mSha,
    "example.com/companies_onboarded_count",
    "count",
    "151",
    { ...daily, released_at: "2027-01-05T10:00:00Z" },
    "daily; never_decrease",
    2,
  );
  corrected.replaces = original.item_id;
  const cSalt = label(`snapshot/${corrected.item_id}/salt`);
  const cCommit = commitItems([{ item: corrected, salt: cSalt }]);
  const cDecl = {
    contract_id: `00${label("snapshot/contract-id/r2")}`,
    update_id: `1220${label("snapshot/update-id/r2")}`,
    record_time: "2027-01-05T10:00:30Z",
    mode: "root" as const,
  };
  const cServed = await signItem(stampAnchor(corrected, cDecl, cCommit), signer);

  const keyBlock = {
    key_id: TEST_KEY_ID,
    alg: "ed25519",
    seed_hex: TEST_KEY_SEED,
    public_key: toBase64(pub),
    warning: "Published test key. Never use it to sign a real feed.",
  };
  const snapshot = {
    description:
      "One root-mode snapshot of seven illustrative items (three equity profile metrics, one of them a flow released for the day, and four example.com extension metrics, one of them a flow held by its freeze), padded to 8 leaves. Leaves are ordered by item_id (UTF-8 bytes), padding last. hashed_text is the RFC 8785 text of the item without evidence.anchor and signature. Each served item is stamped with its anchor and signed: signature = Ed25519(key, ASCII signing_domain || 0x00 || canonical item without signature). non_canonical_base64 lists encodings that a lenient decoder reads as the same bytes as `canonical` but that set an unused padding bit: a verifier must reject each (SPEC 1).",
    signing_domain: ITEM_SIGNATURE_DOMAIN,
    key: keyBlock,
    methodology: { file: "spec/examples/methodology.json", sha256: mSha },
    feed_id: FEED,
    date: DATE,
    revision: "1",
    root: commitment.root,
    tree_size: String(commitment.tree_size),
    declaration,
    leaves: commitment.leaves.map((l) => ({
      item_id: l.item_id,
      leaf_index: String(l.leaf_index),
      salt: l.salt,
      hashed_item: JSON.parse(l.hashed_text),
      hashed_text: l.hashed_text,
      leaf_hash: l.leaf_hash,
      inclusion_path: l.inclusion_path,
    })),
    padding: commitment.padding.map((p, i) => ({
      leaf_index: String(commitment.leaves.length + i),
      salt: p.salt,
      leaf_hash: p.leaf_hash,
    })),
    served_items: served.map((s) => ({
      item: s,
      signing_input_sha256: sha256Hex(signingInput(s)),
    })),
    non_canonical_base64: [
      { name: "signature with a padding bit set", field: "served_items[0].item.signature.sig" },
      { name: "public key with a padding bit set", field: "key.public_key" },
    ].map(({ name, field }) => {
      const canonical =
        field === "key.public_key" ? keyBlock.public_key : (served[0]?.signature?.sig ?? "");
      return { name, field, canonical, value: withPaddingBit(canonical) };
    }),
  };
  const correction = {
    description:
      "A correction: revision 2 of the same date, as a new declaration that supersedes revision 1. The corrected item gets a new item_id (suffix :r2) and names the original in `replaces`. The original item stays valid and served; its declaration may be archived once a log commits to it (SPEC 6, History).",
    key: keyBlock,
    feed_id: FEED,
    date: DATE,
    revision: "2",
    supersedes: declaration.contract_id,
    replaces: original.item_id,
    root: cCommit.root,
    tree_size: String(cCommit.tree_size),
    declaration: cDecl,
    leaf: {
      item_id: corrected.item_id,
      salt: cSalt,
      hashed_text: cCommit.leaves[0]?.hashed_text,
      leaf_hash: cCommit.leaves[0]?.leaf_hash,
    },
    served_item: { item: cServed, signing_input_sha256: sha256Hex(signingInput(cServed)) },
  };
  return {
    snapshot,
    correction,
    served,
    cServed,
    keyBlock,
    declaration,
    cDecl,
    commitment,
    cCommit,
  };
}

/* ML-DSA-65 --------------------------------------------------------- */

/** The snapshot vector's first item under an ML-DSA-65 key: only `signature` differs. */
async function mlDsaVectors(b: Built) {
  const seed = Buffer.from(ML_DSA_TEST_KEY_SEED, "hex");
  const publicKey = mlDsa65PublicKeyFromSeed(seed);
  const signer = mlDsa65SeedSigner(signingKeyIdFor(FEED, publicKey, "ml-dsa-65"), seed, {
    deterministic: true,
  });
  const item = await signItem(b.served[0] as CadfItem, signer);
  const signature = item.signature as ItemSignature;
  const key = toBase64(publicKey);
  const flipped = `${signature.sig[0] === "A" ? "B" : "A"}${signature.sig.slice(1)}`;
  return {
    description:
      "The first served item of snapshot.json signed with ML-DSA-65 (FIPS 204, pure, empty context string) instead of Ed25519. The signing input, the leaf and the anchor are the same as under Ed25519. The signature is FIPS 204's deterministic variant, so it can be reproduced from the seed; a publisher SHOULD sign hedged, and a verifier cannot tell the two apart. Each entry of reject replaces the item's signature or the public key: a verifier must refuse the item.",
    signing_domain: ITEM_SIGNATURE_DOMAIN,
    key: {
      key_id: signer.keyId,
      alg: "ml-dsa-65",
      seed_hex: ML_DSA_TEST_KEY_SEED,
      public_key: key,
      warning: "Published test key. Never use it to sign a real feed.",
    },
    root: b.commitment.root,
    served_item: { item, signing_input_sha256: sha256Hex(signingInput(item)) },
    reject: [
      { name: "a changed signature", signature: { ...signature, sig: flipped } },
      { name: "a truncated signature", signature: { ...signature, sig: signature.sig.slice(4) } },
      {
        name: "an ML-DSA-65 signature labelled ed25519",
        signature: { ...signature, alg: "ed25519" },
      },
      {
        name: "an algorithm the spec does not define",
        signature: { ...signature, alg: "ml-dsa-87" },
      },
      { name: "public key with a padding bit set", public_key: withPaddingBit(key) },
    ],
  };
}

type Built = Awaited<ReturnType<typeof snapshotVectors>>;

/** cadf-declaration 0.6.0 (SPEC 15), by version, so a later release leaves the vectors unchanged. */
const HISTORY_PACKAGE_ID = (() => {
  const release = DECLARATION_RELEASES.find((r) => r.version === "0.6.0");
  if (!release) throw new Error("cadf-declaration 0.6.0 is not listed in DECLARATION_RELEASES");
  return release.packageId;
})();

/* History log ------------------------------------------------------- */

/** The example log: the snapshot and its correction, then one snapshot a day. */
function logEntries(b: Built): LogEntry[] {
  const first = [
    { feedId: FEED, asOf: AS_OF, revision: 1, merkleRoot: b.commitment.root },
    { feedId: FEED, asOf: AS_OF, revision: 2, merkleRoot: b.cCommit.root },
  ];
  const later = Array.from({ length: 7 }, (_, i) => ({
    feedId: FEED,
    asOf: `2027-01-0${i + 1}T23:59:59Z`,
    revision: 1,
    merkleRoot: label(`log/snapshot-root/${i + 1}`),
  }));
  return [...first, ...later];
}

/** A copy of `xs` with element `i` replaced. */
const replaceAt = <T>(xs: readonly T[], i: number, value: T): T[] =>
  xs.map((x, j) => (j === i ? value : x));

/** The same hash with its first hex digit changed. */
const flip = (h: string) => `${h[0] === "0" ? "1" : "0"}${h.slice(1)}`;

function logVectors(b: Built) {
  const entries = logEntries(b);
  const leaves = entries.map(logLeafHash);
  const rootAt = (size: number) => logRoot(entries.slice(0, size));
  const consistency = [];
  for (let n = 1; n <= entries.length; n++) {
    for (let m = 1; m <= n; m++) {
      consistency.push({
        m: String(m),
        n: String(n),
        first: rootAt(m),
        second: rootAt(n),
        proof: consistencyProof(leaves, m, n),
      });
    }
  }
  const p37 = consistencyProof(leaves, 3, 7);
  const p48 = consistencyProof(leaves, 4, 8);
  const reject = (
    name: string,
    m: number,
    n: number,
    first: string,
    second: string,
    proof: string[],
  ) => ({
    name,
    m: String(m),
    n: String(n),
    first,
    second,
    proof,
  });
  const inclusion = logInclusionPath(entries.slice(0, 7), 2);
  return {
    description:
      "History logs (SPEC 5.7). entry_bytes is the RFC 8785 text of {as_of, feed_id, merkle_root, revision} with revision a decimal string; leaf_hash = SHA-256(0x00 || entry_bytes). The log of size n is the tree of SPEC 5.4 over the first n leaves. Inclusion paths have the form of SPEC 5.5. A consistency proof from size m to size n (1 <= m <= n) is the RFC 9162 2.1.4 proof, hashes in RFC order with no sides, empty when m = n; `first` and `second` are the roots at m and n. A verifier rejects every case in `consistency_rejects` and `inclusion_rejects`, and refuses to build an entry from any of `entry_rejects`.",
    feed_id: FEED,
    entries: entries.map((e, i) => ({
      log_index: String(i),
      as_of: e.asOf,
      revision: String(e.revision),
      merkle_root: e.merkleRoot,
      entry_bytes_utf8: new TextDecoder().decode(logEntryBytes(e)),
      leaf_hash: leaves[i],
    })),
    logs: entries.map((_, i) => {
      const size = i + 1;
      return {
        size: String(size),
        root: rootAt(size),
        paths: entries.slice(0, size).map((__, j) => ({
          log_index: String(j),
          inclusion_path: logInclusionPath(entries.slice(0, size), j),
        })),
      };
    }),
    consistency,
    consistency_rejects: [
      reject("m = 0", 0, 3, rootAt(1), rootAt(3), consistencyProof(leaves, 1, 3)),
      reject("m > n", 5, 3, rootAt(5), rootAt(3), []),
      reject("m = n with a non-empty proof", 4, 4, rootAt(4), rootAt(4), [rootAt(4)]),
      reject("m = n with different roots", 4, 4, rootAt(4), rootAt(5), []),
      reject("m < n with an empty proof", 3, 7, rootAt(3), rootAt(7), []),
      reject(
        "a proof hash changed",
        3,
        7,
        rootAt(3),
        rootAt(7),
        replaceAt(p37, 1, flip(p37[1] as string)),
      ),
      reject("first root changed", 3, 7, flip(rootAt(3)), rootAt(7), p37),
      reject("second root changed", 3, 7, rootAt(3), flip(rootAt(7)), p37),
      reject("a hash appended", 3, 7, rootAt(3), rootAt(7), [...p37, rootAt(3)]),
      reject("last hash dropped", 3, 7, rootAt(3), rootAt(7), p37.slice(0, -1)),
      reject("proof for another m", 2, 7, rootAt(3), rootAt(7), p37),
      reject("power-of-two m with first prepended by the prover", 4, 8, rootAt(4), rootAt(8), [
        rootAt(4),
        ...p48,
      ]),
      reject(
        "uppercase hex",
        3,
        7,
        rootAt(3),
        rootAt(7),
        replaceAt(p37, 0, (p37[0] as string).toUpperCase()),
      ),
      reject(
        "old log is not a prefix (entry 1 changed)",
        3,
        7,
        logRoot([
          entries[0] as LogEntry,
          { ...(entries[1] as LogEntry), revision: 3 },
          entries[2] as LogEntry,
        ]),
        rootAt(7),
        p37,
      ),
    ],
    inclusion_rejects: [
      {
        name: "path of another index",
        log_index: "3",
        size: "7",
        root: rootAt(7),
        entry_index: "2",
        inclusion_path: inclusion,
      },
      {
        name: "side flipped",
        log_index: "2",
        size: "7",
        root: rootAt(7),
        entry_index: "2",
        inclusion_path: inclusion.map((st, i) =>
          i === 0 ? { ...st, side: st.side === "left" ? "right" : "left" } : st,
        ),
      },
      {
        name: "root of another size",
        log_index: "2",
        size: "7",
        root: rootAt(6),
        entry_index: "2",
        inclusion_path: inclusion,
      },
      {
        name: "entry of another index",
        log_index: "2",
        size: "7",
        root: rootAt(7),
        entry_index: "3",
        inclusion_path: inclusion,
      },
    ],
    entry_rejects: [
      {
        name: "revision 0",
        feed_id: FEED,
        as_of: AS_OF,
        revision: "0",
        merkle_root: b.commitment.root,
      },
      {
        name: "revision with a leading zero",
        feed_id: FEED,
        as_of: AS_OF,
        revision: "01",
        merkle_root: b.commitment.root,
      },
      {
        name: "uppercase merkle_root",
        feed_id: FEED,
        as_of: AS_OF,
        revision: "1",
        merkle_root: b.commitment.root.toUpperCase(),
      },
      {
        name: "as_of without a time",
        feed_id: FEED,
        as_of: DATE,
        revision: "1",
        merkle_root: b.commitment.root,
      },
    ],
  };
}

/* Spec examples, built from the vectors so their signatures verify -- */

function writeExample(name: string, value: unknown): void {
  writeFileSync(`${root}spec/examples/${name}`, `${JSON.stringify(value, null, 2)}\n`);
}

function examples(b: Built): void {
  const base = "https://feed.example.com";
  const publisher = {
    party_id: "example-publisher::1220<namespace>",
    display_name: "Example Registry",
    signing_key_id: TEST_KEY_ID,
  };
  writeExample("item.json", b.served[0]);
  const flow = b.served.find((i) => i.period_start !== undefined);
  if (!flow) throw new Error("the snapshot has no flow item");
  writeExample("item-flow.json", flow);
  writeExample("feed.json", {
    spec_version: SPEC_VERSION,
    feed_id: FEED,
    publisher,
    network: "devnet",
    generated_at: "2027-01-05T10:01:00Z",
    next: "c2VxOjc",
    has_more: false,
    supersessions: [{ item_id: b.cServed.replaces, replaced_by: b.cServed.item_id }],
    items: [...b.served, b.cServed],
  });
  // The declaration runs on cadf-declaration 0.6.0; the synchronizer id is illustrative.
  const EXAMPLE_TEMPLATE_ID = `${HISTORY_PACKAGE_ID}:Cadf.Declaration:CadfDeclaration`;
  const EXAMPLE_SYNCHRONIZER_ID = `example-synchronizer::1220${label("snapshot/synchronizer-id")}`;
  // The example feed's log so far: the snapshot (entry 0) and its correction (entry 1), the head.
  const log = logEntries(b).slice(0, 2);
  const logLeaves = log.map(logLeafHash);
  const history = (size: number, previous: string | null) => ({
    size: String(size),
    root: logRoot(log.slice(0, size)),
    previous,
  });
  const logProof = (index: number) => ({
    head_size: String(log.length),
    head_root: logRoot(log),
    inclusion_path: logInclusionPath(log, index),
  });
  const blob = (r: string) => toBase64(utf8(`illustrative created-event blob ${r}`));
  writeExample("archive.json", {
    spec_version: SPEC_VERSION,
    feed_id: FEED,
    date: DATE,
    snapshots: [
      {
        revision: "1",
        as_of: AS_OF,
        methodology_url: METHODOLOGY_URL,
        methodology_sha256: b.snapshot.methodology.sha256,
        signing_key_id: TEST_KEY_ID,
        declaration: {
          ...b.declaration,
          merkle_root: b.commitment.root,
          tree_size: String(b.commitment.tree_size),
          created_event_blob: blob("r1"),
          template_id: EXAMPLE_TEMPLATE_ID,
          synchronizer_id: EXAMPLE_SYNCHRONIZER_ID,
          supersedes: null,
          log_index: "0",
          history: history(1, null),
        },
        log_proof: logProof(0),
        consistency_proof: null,
        padding_leaves: b.commitment.padding.map((p) => p.leaf_hash),
        items: b.served,
      },
      {
        revision: "2",
        as_of: AS_OF,
        methodology_url: METHODOLOGY_URL,
        methodology_sha256: b.snapshot.methodology.sha256,
        signing_key_id: TEST_KEY_ID,
        declaration: {
          ...b.cDecl,
          merkle_root: b.cCommit.root,
          tree_size: String(b.cCommit.tree_size),
          created_event_blob: blob("r2"),
          template_id: EXAMPLE_TEMPLATE_ID,
          synchronizer_id: EXAMPLE_SYNCHRONIZER_ID,
          supersedes: b.declaration.contract_id,
          log_index: "1",
          history: history(2, b.declaration.contract_id),
        },
        log_proof: logProof(1),
        consistency_proof: consistencyProof(logLeaves, 1, 2),
        padding_leaves: [],
        items: [b.cServed],
      },
    ],
  });
  writeExample("discovery.json", {
    spec_version: SPEC_VERSION,
    publisher: { party_id: publisher.party_id, display_name: publisher.display_name },
    network: "devnet",
    feeds: [
      {
        feed_id: FEED,
        title: "Example Registry equity aggregates",
        profiles: ["equity/0.1"],
        feed_url: `${base}/${FEED}/feed.json`,
        atom_url: `${base}/${FEED}/feed.atom`,
        archive_url_template: `${base}/${FEED}/archive/{date}`,
        methodology_url: METHODOLOGY_URL,
        mode: "root",
        anchored: true,
        history: "log",
        log_url: `${base}/${FEED}/log`,
      },
    ],
    signing_keys: [
      {
        key_id: TEST_KEY_ID,
        alg: "ed25519",
        public_key: b.keyBlock.public_key,
        status: "active",
        valid_from: "2026-11-01T00:00:00Z",
        valid_until: null,
      },
    ],
    observer_parties: [],
    declaration_template: {
      package_name: "cadf-declaration",
      template: "Cadf.Declaration:CadfDeclaration",
      package_id: HISTORY_PACKAGE_ID,
    },
  });
  writeExample("log.json", {
    spec_version: SPEC_VERSION,
    feed_id: FEED,
    publisher: { party_id: publisher.party_id, display_name: publisher.display_name },
    network: "devnet",
    generated_at: "2027-01-05T10:01:00Z",
    head: {
      ...b.cDecl,
      merkle_root: b.cCommit.root,
      history: history(2, b.declaration.contract_id),
      created_event_blob: blob("r2"),
      template_id: EXAMPLE_TEMPLATE_ID,
      synchronizer_id: EXAMPLE_SYNCHRONIZER_ID,
      observers: [],
    },
    entries: log.map((e, i) => ({
      log_index: String(i),
      as_of: e.asOf,
      revision: String(e.revision),
      merkle_root: e.merkleRoot,
      contract_id: i === 0 ? b.declaration.contract_id : b.cDecl.contract_id,
      active: i === log.length - 1,
    })),
  });
}

async function main(): Promise<void> {
  write("canonical-json.json", canonicalVectors());
  write("merkle.json", merkleVectors());
  const built = await snapshotVectors();
  write("snapshot.json", built.snapshot);
  write("correction.json", built.correction);
  write("ml-dsa-65.json", await mlDsaVectors(built));
  write("log.json", logVectors(built));
  write("flows.json", flowVectors());
  write("points.json", pointVectors());
  write("rules.json", ruleVectors());
  write("items.json", await itemVectors());
  examples(built);
}

await main();
