/**
 * The item vectors (`vectors/items.json`): a full-mode snapshot whose items
 * have dimensions, and items a verifier must refuse, each with the step of
 * VERIFY "Check an item" that fails. The expected steps are stated here from
 * the text, and generating the file fails when the reference validator
 * disagrees with them.
 */
import {
  type Asset,
  assetText,
  type CadfItem,
  canonicalize,
  commitItems,
  ed25519PublicKeyFromSeed,
  ed25519SeedSigner,
  type HashedItem,
  hashedForm,
  itemLeafHash,
  makeItemId,
  type SigningKey,
  sha256Hex,
  signItem,
  signingInput,
  signingKeyIdFor,
  stampAnchor,
  toBase64,
  utf8,
  verifyItemAnchor,
} from "../src/core/index.js";
import { methodologyHash } from "../src/publisher/methodology.js";
import type { Methodology, MethodologyMetric } from "../src/publisher/types.js";
import {
  bundledProfiles,
  checkItemProfile,
  correctionErrors,
  itemIdErrors,
  itemPeriodErrors,
  itemSignatureErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  parseDocument,
  releaseErrors,
  validateDocument,
} from "../src/validate/index.js";

const label = (s: string) => sha256Hex(utf8(`cadf-vectors/items/${s}`));
const FEED = "example-items";
const AS_OF = "2027-01-01T00:00:00Z";
const METHODOLOGY_URL = "https://feed.example.com/methodology/item-vectors-0.1";

const SEED = label("ed25519-test-key-0");
const publicKey = ed25519PublicKeyFromSeed(Buffer.from(SEED, "hex"));
const KEY_ID = signingKeyIdFor(FEED, publicKey);
const signer = ed25519SeedSigner(KEY_ID, Buffer.from(SEED, "hex"));
const signingKey: SigningKey = {
  key_id: KEY_ID,
  alg: "ed25519",
  public_key: toBase64(publicKey),
  status: "active",
  valid_from: "2026-11-01T00:00:00Z",
  valid_until: null,
};

const OUTSTANDING = "equity-aggregate/shares_outstanding";
const WIDGETS = "example.com/widgets_count";

const ASSET = {
  id_scheme: "registry-scoped",
  id: "example:all-registers",
  asset_class: "equity",
};

function entry(
  key: string,
  unit: string,
  dimensions: Record<string, string> = {},
): MethodologyMetric {
  return {
    key,
    kind: "point",
    unit,
    asset: ASSET,
    profile: "equity-aggregate/0.1",
    description: `${key}, for the item vectors.`,
    dimensions,
    aggregation: "publisher",
  };
}

const methodology: Methodology = {
  name: "item-vectors-0.1",
  feed_id: FEED,
  spec_version: "0.6",
  description:
    "Methodology of the item vectors: points with no, one and two dimensions, the entries in no particular order.",
  metrics: [
    entry(OUTSTANDING, "shares", { class_type: "preferred" }),
    entry(WIDGETS, "count", { region: "north", line: "basic" }),
    entry(WIDGETS, "count"),
    entry(`${WIDGETS}2`, "count"),
    entry(`${WIDGETS}_new`, "count"),
    entry(WIDGETS, "count", { line: "basic" }),
    entry(OUTSTANDING, "shares", { class_type: "all" }),
    entry(OUTSTANDING, "shares", { class_type: "common" }),
  ],
};
const mSha = methodologyHash(methodology);

/** The item of a methodology entry for the vectors' snapshot. */
function itemOf(m: MethodologyMetric, value: string): HashedItem {
  const dimensions = m.dimensions ?? {};
  return {
    item_id: makeItemId({ feedId: FEED, metric: m.key, asset: m.asset, dimensions, asOf: AS_OF }),
    feed_id: FEED,
    profile: "equity-aggregate/0.1",
    asset: ASSET,
    metric: m.key,
    value,
    unit: m.unit,
    as_of: AS_OF,
    dimensions,
    release: {
      value_as_of: AS_OF,
      released_at: "2027-01-01T00:31:10Z",
    },
    privacy: { aggregation: "publisher", suppression: "none" },
    evidence: { methodology: METHODOLOGY_URL, methodology_sha256: mSha },
  };
}

const items = methodology.metrics.map((m, i) => itemOf(m, String((i + 1) * 100)));
const itemWith = (metric: string, dims: Record<string, string>) =>
  items.find(
    (i) => i.metric === metric && canonicalize(i.dimensions) === canonicalize(dims),
  ) as HashedItem;
const common = itemWith(OUTSTANDING, { class_type: "common" });
const two = itemWith(WIDGETS, { line: "basic", region: "north" });

const DECLARATION = {
  contract_id: `00${label("contract-id")}`,
  update_id: `1220${label("update-id")}`,
  record_time: "2027-01-01T00:31:40Z",
  mode: "full" as const,
};

const commit = (list: readonly HashedItem[]) =>
  commitItems(list.map((item) => ({ item, salt: label(`salt/${item.item_id}`) })));
const commitment = commit(items);

const serve = (item: HashedItem, from = commitment) =>
  signItem(stampAnchor(item, DECLARATION, from), signer);

/**
 * A copy of `original` that the publisher itself committed and signed with
 * `change` applied (undefined leaves a member out): only the changed member is wrong with it.
 */
function committed(
  original: HashedItem,
  change: { [K in keyof HashedItem]?: HashedItem[K] | undefined },
): Promise<CadfItem> {
  const item = Object.fromEntries(
    Object.entries({ ...original, ...change }).filter(([, v]) => v !== undefined),
  ) as unknown as HashedItem;
  const rest = items.filter((i) => i !== original);
  return serve(item, commit([...rest, item]));
}

/** `item` as a withdrawal: no value, `withdrawn`, and what it replaces. */
function withdrawal({ value: _value, ...item }: HashedItem): HashedItem {
  return {
    ...item,
    item_id: `${item.item_id}:r2`,
    replaces: item.item_id,
    withdrawn: true,
  };
}

/** `item` with another anchor member, signed again. */
function reanchored(item: CadfItem, change: Partial<NonNullable<CadfItem["evidence"]["anchor"]>>) {
  const anchor = { ...item.evidence.anchor, ...change } as NonNullable<
    CadfItem["evidence"]["anchor"]
  >;
  return signItem({ ...item, evidence: { ...item.evidence, anchor } }, signer);
}

/** VERIFY steps 3 and 4: the leaf folded along the path reaches the anchor's root. */
function foldsToRoot(item: CadfItem): boolean {
  const anchor = item.evidence.anchor;
  if (!anchor) return false;
  let node = itemLeafHash(hashedForm(item), anchor.leaf_salt);
  for (const { hash, side } of anchor.inclusion_path) {
    const [left, right] = side === "right" ? [node, hash] : [hash, node];
    node = sha256Hex(Buffer.concat([Buffer.of(1), Buffer.from(left + right, "hex")]));
  }
  return node === anchor.merkle_root;
}

/**
 * The steps of VERIFY "Check an item" that `item` fails under the reference
 * validator. An item that fails step 1 is not read further. Step 9 needs the
 * archive and is not run.
 */
function failedSteps(item: unknown): string[] {
  if (validateDocument("servedItem", item).length > 0) return ["1"];
  const i = item as CadfItem;
  const folds = foldsToRoot(i);
  const failed: Record<string, boolean> = {
    "2": itemIdErrors(i, FEED).length + (correctionErrors(i)?.length ?? 0) > 0,
    "4": !folds,
    "5": folds && !verifyItemAnchor(i).ok,
    "6": itemSignatureErrors(i, new Map([[KEY_ID, signingKey]])).length > 0,
    "7": methodologyErrors(i, methodology).length > 0,
    "8": itemPeriodErrors(i, methodology).length > 0,
    "10": releaseErrors(i).length > 0,
    "11": checkItemProfile(i, bundledProfiles()).errors.length > 0,
  };
  return Object.keys(failed)
    .filter((step) => failed[step])
    .sort((a, b) => Number(a) - Number(b));
}

async function rejectCases(): Promise<{ name: string; steps: string[]; item: unknown }[]> {
  const good = await serve(common);
  const anchor = good.evidence.anchor as NonNullable<CadfItem["evidence"]["anchor"]>;
  const release = common.release;
  const id = (suffix: string) => ({ item_id: `${common.item_id}${suffix}` });
  return [
    {
      name: "a member the schema does not know, added after signing",
      steps: ["4", "6"],
      item: { ...good, note: "unaudited" },
    },
    {
      name: "an asset the id leaves out",
      steps: ["1"],
      item: await committed(common, { item_id: `${FEED}:${common.metric}:all:${AS_OF}` }),
    },
    {
      name: "another asset in the id",
      steps: ["2"],
      item: await committed(common, {
        item_id: common.item_id.replace("all-registers", "one-register"),
      }),
    },
    { name: "a value that is a JSON number", steps: ["1"], item: { ...good, value: 800 } },
    {
      name: "a value with a trailing newline",
      steps: ["1"],
      item: await committed(common, { value: "800\n" }),
    },
    {
      name: "an empty unit",
      steps: ["1"],
      item: await committed(common, { unit: "" }),
    },
    {
      name: "an item without a value that is no withdrawal",
      steps: ["1"],
      item: await committed(common, {
        ...withdrawal(common),
        value: undefined,
        withdrawn: undefined,
      }),
    },
    {
      name: "a withdrawal that gives a value",
      steps: ["1"],
      item: await committed(common, { ...withdrawal(common), value: "800" }),
    },
    {
      name: "a withdrawal that replaces nothing",
      steps: ["1"],
      item: await committed(common, {
        ...withdrawal(common),
        value: undefined,
        replaces: undefined,
      }),
    },
    {
      name: "a revision 1 id with a suffix",
      steps: ["1"],
      item: await committed(common, id(":r1")),
    },
    {
      name: "dimensions in the id that are not sorted by key",
      steps: ["2"],
      item: await committed(two, {
        item_id: `${FEED}:${WIDGETS}:${assetText(ASSET)}:region=north,line=basic:${AS_OF}`,
      }),
    },
    {
      name: "a dimension the id leaves out",
      steps: ["2"],
      item: await committed(two, {
        item_id: `${FEED}:${WIDGETS}:${assetText(ASSET)}:region=north:${AS_OF}`,
      }),
    },
    {
      name: "a revision 1 item that names an item it replaces",
      steps: ["2"],
      item: await committed(common, { replaces: common.item_id }),
    },
    {
      name: "a correction that names an item of another snapshot",
      steps: ["2"],
      item: await committed(common, {
        ...id(":r2"),
        replaces: common.item_id.replace(AS_OF, "2026-12-31T00:00:00Z"),
      }),
    },
    {
      name: "a correction that names revision 1 with a suffix, which no item has",
      steps: ["2"],
      item: await committed(common, { ...id(":r2"), replaces: `${common.item_id}:r1` }),
    },
    {
      name: "a value changed after signing",
      steps: ["4", "6"],
      item: { ...good, value: "801" },
    },
    {
      name: "a value changed after the snapshot was committed, and signed again",
      steps: ["4"],
      item: await signItem({ ...good, value: "801" }, signer),
    },
    {
      name: "a valid path replayed at another leaf_index",
      steps: ["5"],
      item: await reanchored(good, { leaf_index: String(Number(anchor.leaf_index) + 1) }),
    },
    {
      name: "a valid path in a tree of another size",
      steps: ["5"],
      item: await reanchored(good, { tree_size: "100" }),
    },
    {
      name: "an asset the methodology does not state",
      steps: ["7"],
      item: await committed(common, {
        asset: { ...common.asset, id: "example:one-register" },
        item_id: common.item_id.replace("all-registers", "one-register"),
      }),
    },
    {
      name: "a series the methodology does not list",
      steps: ["7"],
      item: await committed(two, {
        dimensions: { line: "basic", region: "south" },
        item_id: `${FEED}:${WIDGETS}:${assetText(ASSET)}:line=basic,region=south:${AS_OF}`,
      }),
    },
    {
      name: "a point with a period",
      steps: ["8"],
      item: await committed(itemWith(WIDGETS, {}), {
        period_start: "2026-12-31T00:00:00Z",
        period_end: "2027-01-01T00:00:00Z",
      }),
    },
    {
      name: "a value_as_of after the snapshot's as_of",
      steps: ["10"],
      item: await committed(common, {
        release: { ...release, value_as_of: "2027-01-02T00:00:00Z" },
      }),
    },
    {
      name: "a released_at on a day that does not exist",
      steps: ["10"],
      item: await committed(common, {
        release: { ...release, released_at: "2026-02-30T00:31:10Z" },
      }),
    },
    {
      name: "a released_at after the declaration's record_time",
      steps: ["10"],
      item: await committed(common, {
        release: { ...release, released_at: "2027-01-01T00:31:41Z" },
      }),
    },
    {
      name: "a value of a profile dimension that the profile does not list",
      steps: ["7", "11"],
      item: await committed(common, {
        dimensions: { class_type: "warrant" },
        item_id: `${FEED}:${OUTSTANDING}:${assetText(ASSET)}:class_type=warrant:${AS_OF}`,
      }),
    },
  ];
}

/** The vectors, after checking each against the reference validator. */
export async function itemVectors(): Promise<unknown> {
  const parsed = parseDocument("methodology", methodology);
  if (!parsed.ok) throw new Error(parsed.problems.join("; "));
  const problems = methodologyDocumentErrors(methodology, { feedId: FEED });
  if (problems.length > 0) throw new Error(problems.join("; "));

  const served: CadfItem[] = [];
  for (const leaf of commitment.leaves)
    served.push(await serve(items.find((i) => i.item_id === leaf.item_id) as HashedItem));
  const rejects = await rejectCases();
  const accepts = [
    {
      name: "a member the schema does not know, committed and signed with the rest",
      item: await committed(common, { note: "unaudited" } as Partial<HashedItem>),
    },
    {
      name: "a revision 2 item that replaces nothing: it adds what the snapshot left out",
      item: await committed(common, { item_id: `${common.item_id}:r2` }),
    },
    {
      name: "a withdrawal",
      item: await committed(common, { ...withdrawal(common), value: undefined }),
    },
  ];
  const expected = [
    ...accepts.map((c) => ({ ...c, steps: [] as string[] })),
    ...served.map((item) => ({ name: item.item_id, steps: [] as string[], item: item as unknown })),
    ...rejects,
  ];
  for (const c of expected) {
    const got = failedSteps(c.item);
    if (canonicalize(got) !== canonicalize(c.steps))
      throw new Error(`${c.name}: the validator fails steps ${got}, the vector states ${c.steps}`);
  }

  return {
    description:
      "Item ids and leaf order with dimensions, a full-mode declaration's entries, and items a verifier must refuse. `item_ids`: SPEC 3.6's id for a feed, metric, asset, dimensions, as_of and revision, the dimensions given in no particular order. `snapshot`: one full-mode snapshot of eight items under `methodology`. Leaves are in order of item_id by UTF-8 bytes (SPEC 5.3), where `2` sorts before `:` and `:` before `_`, whatever a locale's collation says; `entries` are the declaration's `items` in that order (SPEC 5.6). `key.key_id` is SPEC 7's id for the feed and the public key. Every one of `served_items` passes VERIFY 'Check an item' steps 1 to 8, 10 and 11 with `key` and `methodology`. `accepts`: more items that pass the same steps. `rejects`: items that fail exactly the `steps` named (an item that fails step 1 is not read further; step 3 computes the leaf that step 4 folds; step 9 needs the archive and is not run). Unless the name says otherwise, the publisher committed and signed the item as it stands, so its leaf, path and signature are valid.",
    feed_id: FEED,
    key: {
      key_id: KEY_ID,
      alg: "ed25519",
      seed_hex: SEED,
      public_key: signingKey.public_key,
      valid_from: signingKey.valid_from,
      valid_until: signingKey.valid_until,
      warning: "Published test key. Never use it to sign a real feed.",
    },
    methodology_url: METHODOLOGY_URL,
    methodology,
    methodology_sha256: mSha,
    item_ids: idCases(),
    snapshot: {
      as_of: AS_OF,
      revision: "1",
      root: commitment.root,
      tree_size: String(commitment.tree_size),
      declaration: DECLARATION,
      entries: commitment.leaves.map((l) => `${l.salt}:${l.hashed_text}`),
      leaf_hashes: commitment.leaves.map((l) => l.leaf_hash),
      served_items: served.map((item) => ({
        item,
        signing_input_sha256: sha256Hex(signingInput(item)),
      })),
    },
    accepts,
    rejects,
  };
}

function idCases() {
  const admin = {
    id_scheme: "cip0056-instrument",
    id: "WIDGET",
    admin: "example-registrar::1220ab",
  };
  const cases: [
    string,
    Record<string, string>,
    number,
    Pick<Asset, "id_scheme" | "id" | "admin">?,
  ][] = [
    ["example.com/widgets_count", {}, 1],
    ["equity-aggregate/shares_outstanding", { class_type: "common" }, 1],
    ["example.com/widgets_count", { region: "north", line: "basic" }, 1],
    ["example.com/widgets_count", { b: "1", a_1: "x", a: "z", "a.b": "y" }, 1],
    ["example.com/widgets_count", { region: "north", line: "basic" }, 2],
    ["example.com/widgets_count", { site: "São Paulo, 2/3" }, 1],
    ["example.com/widgets_count", {}, 12],
    ["example.com/widgets_count", {}, 1, admin],
    [
      "example.com/widgets_count",
      { region: "north" },
      2,
      { id_scheme: "example.com/sites", id: "A 1/2" },
    ],
  ];
  return cases.map(([metric, dimensions, revision, asset = ASSET]) => ({
    feed_id: FEED,
    metric,
    asset,
    dimensions,
    as_of: AS_OF,
    revision: String(revision),
    item_id: makeItemId({ feedId: FEED, metric, asset, dimensions, asOf: AS_OF, revision }),
  }));
}
