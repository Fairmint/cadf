/**
 * An in-process CADF feed for the validator tests: snapshots built with the
 * core library (or taken from a publisher run), served over HTTP with
 * discovery, paged feed.json with `since` and `ETag`, Atom, archive,
 * methodology and key routes.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { sha256Hex, toBase64, utf8 } from "../../src/core/bytes.js";
import { canonicalize } from "../../src/core/canonical-json.js";
import { commitItems, makeItemId, signItem, stampAnchor } from "../../src/core/item.js";
import { paddingLeafHash } from "../../src/core/merkle.js";
import { ed25519SeedSigner, type Signer } from "../../src/core/signing.js";
import type {
  ArchiveSnapshot,
  CadfItem,
  DiscoveryDocument,
  FeedDocument,
  HashedItem,
} from "../../src/core/types.js";
import { type Methodology, methodologyHash } from "../../src/publisher/index.js";
import { isFrozen, suppressionString } from "../../src/rules/engine.js";
import type {
  DeclarationFetcher,
  DeclarationLookup,
  LedgerDeclaration,
} from "../../src/validate/ledger.js";

/** Narrows a value the fixture knows is present; throws otherwise. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("fixture value is missing");
  return value;
}

export const FEED_ID = "example-equity";
/** A placeholder party for tests only. */
export const PARTY = `example-publisher::1220${"ab".repeat(32)}`;
export const PACKAGE_ID = "16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d";
export const TEMPLATE_ID = `${PACKAGE_ID}:Cadf.Declaration:CadfDeclaration`;

export const keyA = ed25519SeedSigner("fixture-key-a", new Uint8Array(32).fill(3));
export const keyB = ed25519SeedSigner("fixture-key-b", new Uint8Array(32).fill(9));

export interface FeedModel {
  discovery: DiscoveryDocument;
  /** Served path (without base) to exact body text. */
  methodologies: Map<string, string>;
  /** Snapshots in publication order. */
  snapshots: ArchiveSnapshot[];
  ledger: Map<string, DeclarationLookup>;
  pageSize: number;
  /** Served path to a raw body that replaces the route's own. */
  rawOverrides?: Map<string, string>;
  /** Test switches for broken servers. */
  ignoreIfNoneMatch?: boolean;
  /** Each `since` page starts one item before the cursor (repeats an item). */
  overlappingPages?: boolean;
  /** Every page says has_more false, even when more items follow. */
  falseHasMore?: boolean;
}

export interface FixtureServer {
  base: string;
  model: FeedModel | null;
  close(): Promise<void>;
}

const json = (v: unknown) => canonicalize(v);

function feedItems(model: FeedModel): CadfItem[] {
  return model.snapshots.flatMap((s) => s.items);
}

function page(model: FeedModel, items: CadfItem[], next: string, hasMore: boolean): FeedDocument {
  return {
    spec_version: "0.1",
    feed_id: FEED_ID,
    publisher: {
      party_id: PARTY,
      display_name: "Example Registry",
      signing_key_id: must(model.discovery.signing_keys.find((k) => k.status === "active")).key_id,
    },
    network: "devnet",
    generated_at: "2027-01-03T01:00:00Z",
    next,
    has_more: hasMore,
    supersessions: items
      .filter((i) => i.replaces !== undefined)
      .map((i) => ({ item_id: must(i.replaces), replaced_by: i.item_id })),
    items,
  };
}

function route(
  model: FeedModel,
  base: string,
  path: string,
  query: URLSearchParams,
): { status: number; type: string; body: string } | null {
  const ok = (body: string, type = "application/json") => ({ status: 200, type, body });
  const raw = model.rawOverrides?.get(path);
  if (raw !== undefined) return ok(raw);
  if (path === "/.well-known/canton-asset-feed.json") return ok(json(model.discovery));
  if (path === "/feed.json") {
    const all = feedItems(model);
    const since = query.get("since");
    if (since === null) {
      const latest = must(model.snapshots[model.snapshots.length - 1]);
      return ok(json(page(model, latest.items, `c${all.length}`, false)));
    }
    const m = /^c([0-9]+)$/.exec(since);
    if (!m) return { status: 400, type: "application/json", body: '{"error":"bad cursor"}' };
    let from = Number(m[1]);
    if (model.overlappingPages && from > 0 && from < all.length) from -= 1;
    const items = all.slice(from, from + model.pageSize);
    const end = from + items.length;
    const hasMore = !model.falseHasMore && end < all.length;
    return ok(json(page(model, items, items.length === 0 ? since : `c${end}`, hasMore)));
  }
  if (path === "/feed.atom") {
    const latest = must(model.snapshots[model.snapshots.length - 1]);
    const entries = latest.items
      .map(
        (i) =>
          `<entry><id>${i.item_id}</id><updated>${i.as_of}</updated><title>${i.metric} ${i.value}</title><content type="application/json">${json(i).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</content></entry>`,
      )
      .join("");
    return ok(
      `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><id>${PARTY}</id><title>Example Registry</title><updated>2027-01-03T01:00:00Z</updated>${entries}</feed>`,
      "application/atom+xml",
    );
  }
  const archive = /^\/archive\/([0-9]{4}-[0-9]{2}-[0-9]{2})$/.exec(path);
  if (archive) {
    const snaps = model.snapshots
      .filter((s) => s.as_of.startsWith(must(archive[1])))
      .sort((a, b) => Number(a.revision) - Number(b.revision));
    if (snaps.length === 0) return null;
    return ok(json({ spec_version: "0.1", feed_id: FEED_ID, date: archive[1], snapshots: snaps }));
  }
  const methodology = model.methodologies.get(path);
  if (methodology !== undefined) return ok(methodology);
  const key = /^\/keys\/(.+)$/.exec(path);
  if (key) {
    const k = model.discovery.signing_keys.find(
      (x) => x.key_id === decodeURIComponent(must(key[1])),
    );
    return k ? ok(json(k)) : null;
  }
  void base;
  return null;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const state: { model: FeedModel | null } = { model: null };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.invalid");
    const r = state.model ? route(state.model, fixture.base, url.pathname, url.searchParams) : null;
    if (!r) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
      return;
    }
    const etag = `"${sha256Hex(utf8(r.body))}"`;
    if (!must(state.model).ignoreIfNoneMatch && req.headers["if-none-match"] === etag) {
      res.writeHead(304, { etag }).end();
      return;
    }
    res.writeHead(r.status, { "content-type": r.type, etag }).end(r.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const fixture: FixtureServer = {
    base: `http://127.0.0.1:${port}`,
    get model() {
      return state.model;
    },
    set model(m) {
      state.model = m;
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
  return fixture;
}

/* ------------------------------------------------------------------ */
/* Building snapshots by hand                                          */
/* ------------------------------------------------------------------ */

export function fixtureMethodology(extra: Methodology["metrics"] = []): Methodology {
  const rule = {
    schedule: "daily" as const,
    lag_days: "0",
    round_down: null,
    never_decrease: true,
    large_change_holdout: null,
    max_share: null,
    min_contributors: null,
    freeze: false,
  };
  const metric = (key: string, source: string) => ({
    key,
    unit: "count",
    profile: "equity/0.1",
    source_key: source,
    source_params: {},
    description: `${key} for the fixture.`,
    dimensions: {},
    trust: "declared" as const,
    aggregation: "publisher" as const,
    tags: ["publisher"],
    rule,
  });
  return {
    cadf_methodology: "0.1",
    name: "fixture-equity-0.1",
    feed_id: FEED_ID,
    spec_version: "0.1",
    description: "Validator fixture methodology.",
    asset: { id_scheme: "registry-scoped", id: "example:all-registers", asset_class: "equity" },
    freeze_tags: [],
    metrics: [
      metric("example.com/companies_onboarded_count", "fixture.issuers"),
      metric("example.com/cap_tables_count", "fixture.registers"),
      metric("example.com/tokenized_securities_count", "fixture.tokens"),
      ...extra,
    ],
  } as Methodology;
}

export interface SnapshotSpec {
  date: string;
  revision?: number;
  supersedes?: string | null;
  values: {
    metric: string;
    value: string;
    dimensions?: Record<string, string>;
    replaces?: string;
  }[];
  padding?: number;
  signer?: Signer;
}

function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

export async function buildSnapshot(
  base: string,
  methodology: Methodology,
  spec: SnapshotSpec,
): Promise<{ snapshot: ArchiveSnapshot; ledger: LedgerDeclaration }> {
  const revision = spec.revision ?? 1;
  const signer = spec.signer ?? keyA;
  const mUrl = `${base}/methodology/${methodology.name}`;
  const mHash = methodologyHash(methodology);
  const after = nextDay(spec.date);
  const hashed: HashedItem[] = spec.values.map((v) => {
    const metric = must(methodology.metrics.find((m) => m.key === v.metric));
    return {
      item_id: makeItemId({
        feedId: FEED_ID,
        metric: v.metric,
        dimensions: v.dimensions ?? {},
        date: spec.date,
        revision,
      }),
      feed_id: FEED_ID,
      profile: metric.profile,
      asset: metric.asset ?? methodology.asset,
      metric: v.metric,
      value: v.value,
      unit: metric.unit,
      as_of: `${spec.date}T23:59:59Z`,
      dimensions: v.dimensions ?? {},
      trust: metric.trust,
      release: {
        schedule: metric.rule.schedule,
        value_as_of: spec.date,
        released_at: `${after}T00:31:00Z`,
        next_release_not_before: nextDay(after),
      },
      privacy: {
        visibility: "public",
        aggregation: metric.aggregation,
        suppression: suppressionString(metric.rule, isFrozen(methodology, metric)),
      },
      evidence: { methodology: mUrl, methodology_sha256: mHash },
      ...(v.replaces ? { replaces: v.replaces } : {}),
    };
  });
  const salt = (i: number) => sha256Hex(utf8(`salt:${spec.date}:${revision}:${i}`));
  const paddingSalts = Array.from({ length: spec.padding ?? 2 }, (_, i) => salt(1000 + i));
  const commitment = commitItems(
    hashed.map((item, i) => ({ item, salt: salt(i) })),
    paddingSalts,
  );
  const digest = sha256Hex(utf8(`${spec.date}:${revision}`));
  const decl = {
    contract_id: `00${digest}`,
    update_id: `1220${sha256Hex(utf8(digest))}`,
    record_time: `${after}T00:31:10Z`,
    mode: "root" as const,
  };
  const items: CadfItem[] = [];
  for (const leaf of commitment.leaves) {
    const item = must(hashed.find((h) => h.item_id === leaf.item_id));
    items.push(await signItem(stampAnchor(item, decl, commitment), signer));
  }
  const supersedes = spec.supersedes ?? null;
  return {
    snapshot: {
      revision: String(revision),
      as_of: `${spec.date}T23:59:59Z`,
      methodology_url: mUrl,
      methodology_sha256: mHash,
      signing_key_id: signer.keyId,
      declaration: {
        ...decl,
        merkle_root: commitment.root,
        tree_size: String(commitment.tree_size),
        created_event_blob: null,
        supersedes,
      },
      padding_leaves: paddingSalts.map(paddingLeafHash),
      items,
    },
    ledger: {
      publisher: PARTY,
      observers: [],
      feedId: FEED_ID,
      asOf: `${spec.date}T23:59:59Z`,
      specVersion: "0.1",
      profiles: ["equity/0.1"],
      methodologyHash: mHash,
      mode: "Root",
      merkleRoot: commitment.root,
      items: [],
      signingKeyId: signer.keyId,
      supersedes,
    },
  };
}

export async function discoveryFor(
  base: string,
  methodology: Methodology,
  keys: Signer[],
): Promise<DiscoveryDocument> {
  return {
    spec_version: "0.1",
    publisher: { party_id: PARTY, display_name: "Example Registry" },
    network: "devnet",
    feeds: [
      {
        feed_id: FEED_ID,
        title: "Example Registry equity aggregates",
        profiles: ["equity/0.1"],
        feed_url: `${base}/feed.json`,
        atom_url: `${base}/feed.atom`,
        archive_url_template: `${base}/archive/{date}`,
        methodology_url: `${base}/methodology/${methodology.name}`,
        mode: "root",
        anchored: true,
      },
    ],
    signing_keys: await Promise.all(
      keys.map(async (k) => ({
        key_id: k.keyId,
        alg: "ed25519" as const,
        public_key: toBase64(await k.publicKey()),
        status: "active" as const,
        valid_from: "2026-01-01T00:00:00Z",
        valid_until: null,
      })),
    ),
    observer_parties: [],
    declaration_template: {
      package_name: "cadf-declaration",
      template: "Cadf.Declaration:CadfDeclaration",
      package_id: PACKAGE_ID,
    },
  };
}

export interface ModelOptions {
  methodology?: Methodology;
  /** Extra values on the second day (for example a company-level item). */
  extraDay2?: SnapshotSpec["values"];
  /** Signer for every snapshot (default key A). */
  signer?: Signer;
  /** Keys listed in discovery (default key A). */
  discoveryKeys?: Signer[];
}

/**
 * Three dates of three metrics each, and a correction of one metric on the
 * second date: four snapshots, in publication order.
 */
export async function buildModel(base: string, opts: ModelOptions = {}): Promise<FeedModel> {
  const m = opts.methodology ?? fixtureMethodology();
  const signer = opts.signer ?? keyA;
  const day = (_date: string, n: number) => [
    { metric: "example.com/companies_onboarded_count", value: String(40 + n) },
    { metric: "example.com/cap_tables_count", value: String(30 + n) },
    { metric: "example.com/tokenized_securities_count", value: "1" },
  ];
  const d1 = await buildSnapshot(base, m, {
    date: "2027-01-01",
    values: day("2027-01-01", 0),
    signer,
  });
  const d2 = await buildSnapshot(base, m, {
    date: "2027-01-02",
    values: [...day("2027-01-02", 1), ...(opts.extraDay2 ?? [])],
    signer,
  });
  const d2r2 = await buildSnapshot(base, m, {
    date: "2027-01-02",
    revision: 2,
    supersedes: d2.snapshot.declaration.contract_id,
    values: [
      {
        metric: "example.com/cap_tables_count",
        value: "32",
        replaces: makeItemId({
          feedId: FEED_ID,
          metric: "example.com/cap_tables_count",
          date: "2027-01-02",
        }),
      },
    ],
    padding: 3,
    signer,
  });
  const d3 = await buildSnapshot(base, m, {
    date: "2027-01-03",
    values: day("2027-01-03", 2),
    signer,
  });
  const snaps = [d1, d2, d2r2, d3];
  return {
    discovery: await discoveryFor(base, m, opts.discoveryKeys ?? [signer]),
    methodologies: new Map([[`/methodology/${m.name}`, canonicalize(m)]]),
    snapshots: snaps.map((s) => s.snapshot),
    ledger: new Map(
      snaps.map((s) => [
        s.snapshot.declaration.contract_id,
        { status: "active" as const, template_id: TEMPLATE_ID, declaration: s.ledger },
      ]),
    ),
    pageSize: 4,
  };
}

/** A ledger fetcher over the model's declarations. */
export function modelLedger(model: () => FeedModel | null): DeclarationFetcher {
  return {
    async fetchDeclaration(contractId) {
      return model()?.ledger.get(contractId) ?? { status: "not_found" };
    },
  };
}
