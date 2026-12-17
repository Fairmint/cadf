/**
 * An in-process CADF feed for the validator tests: snapshots built with the
 * core library (or taken from a publisher run), served over HTTP by the
 * package's own feed server (`src/server` over a `MemoryFeedReader`), so the
 * validator tests exercise the shipped handlers. The model's discovery
 * document is the server's configuration, and a few test switches break the
 * server on purpose.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { sha256Hex, toBase64, utf8 } from "../../src/core/bytes.js";
import { canonicalize } from "../../src/core/canonical-json.js";
import { commitItems, makeItemId, signItem, stampAnchor } from "../../src/core/item.js";
import { type LogEntry, logRoot } from "../../src/core/log.js";
import { paddingLeafHash } from "../../src/core/merkle.js";
import { ed25519SeedSigner, type Signer } from "../../src/core/signing.js";
import type {
  ArchiveSnapshot,
  CadfItem,
  DeclarationHistory,
  DiscoveryDocument,
  HashedItem,
} from "../../src/core/types.js";
import { type Methodology, methodologyHash } from "../../src/publisher/index.js";
import { addDays } from "../../src/rules/dates.js";
import { isFrozen, suppressionString } from "../../src/rules/engine.js";
import {
  comparePositions,
  createFeedHandler,
  type FeedServerContext,
  MemoryFeedReader,
  type PublicFeedReader,
  type PublishedLog,
  type PublishedSnapshot,
} from "../../src/server/index.js";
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
export const PACKAGE_ID = "b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f";
export const TEMPLATE_ID = `${PACKAGE_ID}:Cadf.Declaration:CadfDeclaration`;

export const keyA = ed25519SeedSigner("fixture-key-a", new Uint8Array(32).fill(3));
export const keyB = ed25519SeedSigner("fixture-key-b", new Uint8Array(32).fill(9));

export interface FeedModel {
  discovery: DiscoveryDocument;
  /**
   * Served path (`/methodology/<name>`) to exact body text. The first entry is
   * the methodology the feed runs; any other is served as an archived version.
   */
  methodologies: Map<string, string>;
  /** Snapshots in publication order (published at their record times, moved forward if needed). */
  snapshots: ArchiveSnapshot[];
  ledger: Map<string, DeclarationLookup>;
  /** The feed's log (every feed keeps one); without it the log route answers 404. */
  log?: PublishedLog;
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

/** Published-at times in model order: each declaration's record time, moved forward when needed. */
function publishedSnapshots(model: FeedModel): PublishedSnapshot[] {
  let previous = "";
  return model.snapshots.map((s) => {
    let publishedAt = s.declaration.record_time;
    if (publishedAt <= previous) {
      publishedAt = new Date(Date.parse(previous) + 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    }
    previous = publishedAt;
    return {
      date: s.as_of.slice(0, 10),
      revision: Number(s.revision),
      publishedAt,
      supersedes: s.declaration.supersedes,
      methodologySha256: s.methodology_sha256,
      merkleRoot: s.declaration.merkle_root,
      treeSize: Number(s.declaration.tree_size),
      paddingLeafHashes: s.padding_leaves,
      contractId: s.declaration.contract_id,
      updateId: s.declaration.update_id,
      recordTime: s.declaration.record_time,
      createdEventBlob: s.declaration.created_event_blob,
      templateId: s.declaration.template_id ?? null,
      synchronizerId: s.declaration.synchronizer_id ?? null,
      mode: s.declaration.mode,
      signingKeyId: s.signing_key_id,
      items: s.items,
    };
  });
}

/** Test switch: every `since` page starts one item before its cursor, so it repeats an item. */
function overlapping(reader: PublicFeedReader): PublicFeedReader {
  return {
    newestSnapshotStart: (...a) => reader.newestSnapshotStart(...a),
    latestPublication: (...a) => reader.latestPublication(...a),
    snapshotsOn: (...a) => reader.snapshotsOn(...a),
    keyFirstUse: (...a) => reader.keyFirstUse(...a),
    methodologyHashes: (...a) => reader.methodologyHashes(...a),
    feedLog: (...a) => reader.feedLog(...a),
    async itemsAfter(feedId, after, limit, settledBefore) {
      // A cursor names the last item served (leaf index -1 is the newest-page start, not a cursor).
      if (after === null || after.leafIndex === -1) {
        return reader.itemsAfter(feedId, after, limit, settledBefore);
      }
      const all = await reader.itemsAfter(feedId, null, Number.MAX_SAFE_INTEGER, settledBefore);
      let from = all.findIndex((i) => comparePositions(i.position, after) > 0);
      if (from === -1) return [];
      if (from > 0) from -= 1;
      return all.slice(from, from + limit);
    },
  };
}

/** The `src/server` context that serves a model: its discovery is the configuration. */
export function contextFor(model: FeedModel, base: string): FeedServerContext {
  const d = model.discovery;
  const feed = must(d.feeds[0]);
  const [methodologyPath, methodologyText] = must([...model.methodologies][0]);
  const name = decodeURIComponent(methodologyPath.replace(/^\/methodology\//, ""));
  const log = model.log ?? null;
  const memory = new MemoryFeedReader(feed.feed_id, publishedSnapshots(model), async () => log);
  return {
    config: {
      network: d.network,
      publisher: {
        partyId: d.publisher.party_id,
        displayName: d.publisher.display_name,
        cnsName: d.publisher.cns_name ?? null,
      },
      feedTitle: feed.title,
      mode: feed.mode,
      observers: d.observer_parties,
      ...(d.declaration_template.package_id
        ? { declarationPackageId: d.declaration_template.package_id }
        : {}),
      configuredKeys: d.signing_keys,
      pageSize: model.pageSize,
      settleSeconds: 0,
      serveDisclosureReference: true,
    },
    bundled: { feedId: feed.feed_id, name, profiles: feed.profiles, text: methodologyText },
    reader: model.overlappingPages ? overlapping(memory) : memory,
    // Other methodology versions are served from the archive, as a publisher's would be.
    archive: {
      get: async (key) => {
        const m = /^[^/]+\/methodology\/(.+)\.json$/.exec(key);
        return m?.[1] ? (model.methodologies.get(`/methodology/${m[1]}`) ?? null) : null;
      },
    },
    activeKey: async () => null,
    baseUrl: base,
    feedStart: null,
    now: () => new Date("2100-01-01T00:00:00Z"),
  };
}

async function respond(model: FeedModel, base: string, url: URL, ifNoneMatch?: string) {
  const raw = model.rawOverrides?.get(url.pathname);
  if (raw !== undefined) {
    return new Response(raw, { headers: { "content-type": "application/json; charset=utf-8" } });
  }
  const headers = new Headers();
  if (ifNoneMatch !== undefined && !model.ignoreIfNoneMatch)
    headers.set("if-none-match", ifNoneMatch);
  const res = await createFeedHandler(contextFor(model, base))(new Request(url, { headers }));
  if (model.falseHasMore && url.pathname.endsWith("/feed.json") && res.status === 200) {
    // Test switch: the page lies that nothing follows.
    const doc = JSON.parse(await res.text()) as { has_more: boolean };
    doc.has_more = false;
    return new Response(canonicalize(doc), { status: 200, headers: res.headers });
  }
  return res;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const state: { model: FeedModel | null } = { model: null };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.invalid");
    const ifNoneMatch = req.headers["if-none-match"];
    const model = state.model;
    if (!model) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}');
      return;
    }
    respond(model, fixture.base, url, typeof ifNoneMatch === "string" ? ifNoneMatch : undefined)
      .then(async (r) => {
        res.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text());
      })
      .catch((error: unknown) => {
        res.writeHead(500, { "content-type": "text/plain" }).end(String(error));
      });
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
    kind: "point" as const,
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
    cadf_methodology: "0.2",
    name: "fixture-equity-0.1",
    feed_id: FEED_ID,
    spec_version: "0.3",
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
    /** A flow's period, `[start date, end date)`; its `value_as_of` defaults to the period's last day. */
    period?: readonly [string, string];
    valueAsOf?: string;
    /** Default: the day after `date` at 00:31:00Z. */
    releasedAt?: string;
  }[];
  padding?: number;
  signer?: Signer;
  /** The declaration's record time. Default: the day after `date` at 00:31:10Z. */
  recordTime?: string;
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
      ...(v.period
        ? { period_start: `${v.period[0]}T00:00:00Z`, period_end: `${v.period[1]}T00:00:00Z` }
        : {}),
      dimensions: v.dimensions ?? {},
      trust: metric.trust,
      release: {
        schedule: metric.rule.schedule,
        value_as_of: v.valueAsOf ?? (v.period ? addDays(v.period[1], -1) : spec.date),
        released_at: v.releasedAt ?? `${after}T00:31:00Z`,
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
    record_time: spec.recordTime ?? `${after}T00:31:10Z`,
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
        // Placeholders until the snapshot enters the log (`logOver`); the server serves the real ones.
        log_index: "0",
        history: { size: "1", root: "0".repeat(64), previous: null },
      },
      log_proof: { head_size: "1", head_root: "0".repeat(64), inclusion_path: [] },
      consistency_proof: null,
      padding_leaves: paddingSalts.map(paddingLeafHash),
      items,
    },
    ledger: {
      publisher: PARTY,
      observers: [],
      feedId: FEED_ID,
      asOf: `${spec.date}T23:59:59Z`,
      specVersion: "0.3",
      profiles: ["equity/0.1"],
      methodologyHash: mHash,
      mode: "Root",
      merkleRoot: commitment.root,
      items: [],
      signingKeyId: signer.keyId,
      revision: String(revision),
      supersedes,
      // Set when the snapshot enters the log (`logOver`).
      history: null,
    },
  };
}

export async function discoveryFor(
  base: string,
  methodology: Methodology,
  keys: Signer[],
): Promise<DiscoveryDocument> {
  return {
    spec_version: "0.3",
    publisher: { party_id: PARTY, display_name: "Example Registry" },
    network: "devnet",
    feeds: [
      {
        feed_id: FEED_ID,
        title: "Example Registry equity aggregates",
        profiles: ["equity/0.1"],
        feed_url: `${base}/${FEED_ID}/feed.json`,
        atom_url: `${base}/${FEED_ID}/feed.atom`,
        archive_url_template: `${base}/${FEED_ID}/archive/{date}`,
        methodology_url: `${base}/methodology/${methodology.name}`,
        mode: "root",
        anchored: true,
        history: "log",
        log_url: `${base}/${FEED_ID}/log`,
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
  /**
   * Extra values from the second day on (for example a company-level item):
   * once released, a series is in every later snapshot.
   */
  extraFromDay2?: SnapshotSpec["values"];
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
    values: [...day("2027-01-02", 1), ...(opts.extraFromDay2 ?? [])],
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
    values: [...day("2027-01-03", 2), ...(opts.extraFromDay2 ?? [])],
    signer,
  });
  const snaps = [d1, d2, d2r2, d3];
  return {
    discovery: await discoveryFor(base, m, opts.discoveryKeys ?? [signer]),
    methodologies: new Map([[`/methodology/${m.name}`, canonicalize(m)]]),
    ...logOver(snaps),
    pageSize: 4,
  };
}

/**
 * Enters the snapshots into the feed's log in publication order, as a
 * publisher does: each declaration's `history` commits to every entry
 * through its own, the first is created and every later one advances the
 * one before, so only the last (the head) is active on the ledger.
 */
export function logOver(
  snaps: { snapshot: ArchiveSnapshot; ledger: LedgerDeclaration }[],
): Pick<FeedModel, "snapshots" | "ledger" | "log"> {
  const entries: LogEntry[] = snaps.map(({ snapshot: s }) => ({
    feedId: FEED_ID,
    asOf: s.as_of,
    revision: s.revision,
    merkleRoot: s.declaration.merkle_root,
  }));
  const histories: DeclarationHistory[] = snaps.map((_, i) => ({
    size: String(i + 1),
    root: logRoot(entries.slice(0, i + 1)),
    previous: i === 0 ? null : must(snaps[i - 1]).snapshot.declaration.contract_id,
  }));
  const last = snaps.length - 1;
  for (const [i, s] of snaps.entries()) {
    const history = must(histories[i]);
    s.snapshot.declaration.log_index = String(i);
    s.snapshot.declaration.history = history;
    s.ledger.history = history;
  }
  const head = must(snaps[last]).snapshot.declaration;
  return {
    snapshots: snaps.map((s) => s.snapshot),
    ledger: new Map(
      snaps.map((s, i): [string, DeclarationLookup] => [
        s.snapshot.declaration.contract_id,
        i === last
          ? { status: "active", template_id: TEMPLATE_ID, declaration: s.ledger }
          : { status: "archived", template_id: TEMPLATE_ID, declaration: s.ledger },
      ]),
    ),
    log: {
      entries: snaps.map(({ snapshot: s }, i) => ({
        logIndex: i,
        date: s.as_of.slice(0, 10),
        revision: Number(s.revision),
        merkleRoot: s.declaration.merkle_root,
        contractId: s.declaration.contract_id,
        history: must(histories[i]),
        active: i === last,
      })),
      head: {
        updateId: head.update_id,
        recordTime: head.record_time,
        mode: head.mode,
        createdEventBlob: head.created_event_blob,
        observers: [],
      },
    },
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
