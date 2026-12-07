/**
 * Writes the CADF test vectors in `vectors/`. Deterministic: salts and the
 * test key are derived from fixed labels, and Ed25519 signatures are
 * deterministic. Run with `bun scripts/generate-vectors.ts`; the vectors
 * test fails if the checked-in files differ from what the text defines.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type CadfItem,
  canonicalize,
  commitItems,
  ed25519PublicKeyFromSeed,
  ed25519SeedSigner,
  type HashedItem,
  ITEM_SIGNATURE_DOMAIN,
  inclusionPath,
  leafHash,
  makeItemId,
  merkleRoot,
  sha256Hex,
  signItem,
  signingInput,
  stampAnchor,
  toBase64,
  utf8,
} from "../src/core/index.js";
import { methodologyHash } from "../src/publisher/methodology.js";
import type { Methodology } from "../src/publisher/types.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const label = (s: string) => sha256Hex(utf8(`cadf-vectors/${s}`));

export const TEST_KEY_ID = "cadf-test-vector-key-0";
export const TEST_KEY_SEED = label("ed25519-test-key-0");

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
  ];
  const salts = items.map((it) => label(`snapshot/${it.item_id}/salt`));
  const paddingSalts = [0, 1, 2].map((i) => label(`snapshot/${DATE}/padding/${i}`));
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
      "One root-mode snapshot of five illustrative items (two equity profile metrics and three example.com extension metrics), padded to 8 leaves. Leaves are ordered by item_id (UTF-8 bytes), padding last. hashed_text is the RFC 8785 text of the item without evidence.anchor and signature. Each served item is stamped with its anchor and signed: signature = Ed25519(key, ASCII signing_domain || 0x00 || canonical item without signature). non_canonical_base64 lists encodings that a lenient decoder reads as the same bytes as `canonical` but that set an unused padding bit: a verifier must reject each (SPEC 1).",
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
      "A correction: revision 2 of the same date, as a new declaration that supersedes revision 1. The corrected item gets a new item_id (suffix :r2) and names the original in `replaces`. The original declaration and item stay valid and served.",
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

/* Spec examples, built from the vectors so their signatures verify -- */

type Built = Awaited<ReturnType<typeof snapshotVectors>>;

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
  writeExample("feed.json", {
    spec_version: "0.1",
    feed_id: FEED,
    publisher,
    network: "devnet",
    generated_at: "2027-01-05T10:01:00Z",
    next: "c2VxOjc",
    has_more: false,
    supersessions: [{ item_id: b.cServed.replaces, replaced_by: b.cServed.item_id }],
    items: [...b.served, b.cServed],
  });
  // The released cadf-declaration 0.2.0 template, and an illustrative synchronizer id.
  const EXAMPLE_TEMPLATE_ID =
    "f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85:Cadf.Declaration:CadfDeclaration";
  const EXAMPLE_SYNCHRONIZER_ID = `example-synchronizer::1220${label("snapshot/synchronizer-id")}`;
  writeExample("archive.json", {
    spec_version: "0.1",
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
          created_event_blob: toBase64(utf8("illustrative created-event blob r1")),
          template_id: EXAMPLE_TEMPLATE_ID,
          synchronizer_id: EXAMPLE_SYNCHRONIZER_ID,
          supersedes: null,
        },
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
          created_event_blob: toBase64(utf8("illustrative created-event blob r2")),
          template_id: EXAMPLE_TEMPLATE_ID,
          synchronizer_id: EXAMPLE_SYNCHRONIZER_ID,
          supersedes: b.declaration.contract_id,
        },
        padding_leaves: [],
        items: [b.cServed],
      },
    ],
  });
  writeExample("discovery.json", {
    spec_version: "0.1",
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
      package_id: null,
    },
  });
}

async function main(): Promise<void> {
  write("canonical-json.json", canonicalVectors());
  write("merkle.json", merkleVectors());
  const built = await snapshotVectors();
  write("snapshot.json", built.snapshot);
  write("correction.json", built.correction);
  examples(built);
}

await main();
