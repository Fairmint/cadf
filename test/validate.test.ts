import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex, utf8 } from "../src/core/bytes.js";
import { canonicalize } from "../src/core/canonical-json.js";
import { itemLeafHash, makeItemId, signItem } from "../src/core/item.js";
import { merkleRoot } from "../src/core/merkle.js";
import {
  type ArchiveDeclaration,
  type ArchiveSnapshot,
  type CadfItem,
  isExtensionKey,
} from "../src/core/types.js";
import {
  archiveSnapshotKey,
  dailySumSource,
  datedListSource,
  fixtureSource,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  type MemoryLedgerOptions,
  MemoryStore,
  type Methodology,
  type PublisherContext,
  parseMethodology,
  runCorrection,
  runThrough,
} from "../src/publisher/index.js";
import { publishedLogOf } from "../src/server/index.js";
import { loadMethodology } from "../src/validate/check-discovery.js";
import {
  bundledProfiles,
  CADF_CHECK_PACKAGE_ID,
  checkItemProfile,
  type DeclarationFetcher,
  disclosureDeclarationFetcher,
  type Finding,
  formatReport,
  jsonApiDeclarationFetcher,
  parseDeclarationArgument,
  parseProfile,
  snapshotRootErrors,
  type ValidationReport,
  validateFeed,
} from "../src/validate/index.js";
import { Session } from "../src/validate/session.js";
import { FakeDisclosureLedger } from "./fixtures/disclosure-ledger.js";
import {
  buildModel,
  buildSnapshot,
  discoveryFor,
  type FeedModel,
  FIXTURE_ASSET,
  type FixtureServer,
  fixtureMethodology,
  keyA,
  keyB,
  logOver,
  modelLedger,
  must,
  PARTY,
  type SnapshotSpec,
  startFixtureServer,
  TEMPLATE_ID,
} from "./fixtures/feed-server.js";

let server: FixtureServer;

beforeAll(async () => {
  server = await startFixtureServer();
});
afterAll(async () => {
  await server.close();
});

const fails = (r: ValidationReport): Finding[] => r.findings.filter((f) => f.status === "fail");

async function validate(model: FeedModel, opts: { ledger?: boolean; since?: string } = {}) {
  server.model = model;
  const ledger: DeclarationFetcher | undefined = opts.ledger
    ? modelLedger(() => server.model)
    : undefined;
  return validateFeed({
    baseUrl: server.base,
    since: opts.since ?? "start",
    ...(ledger ? { ledger } : {}),
  });
}

function expectFailure(r: ValidationReport, check: string, pattern: RegExp): void {
  const hits = fails(r).filter((f) => f.check === check && pattern.test(f.message));
  if (hits.length === 0)
    throw new Error(`expected a ${check} failure matching ${pattern}; got:\n${formatReport(r)}`);
  expect(r.ok).toBe(false);
}

describe("cadf validate against a fixture feed", () => {
  it("passes a conforming feed, with the ledger check", async () => {
    const r = await validate(await buildModel(server.base), { ledger: true });
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.findings.filter((f) => f.status === "warn")).toEqual([]);
    expect(r.stats.items).toBe(10);
    expect(r.stats.snapshots).toBe(4);
    expect(r.stats.declarations).toBe(4);
    expect(r.counts["item.signature"].pass).toBe(10);
    expect(r.counts["item.anchor"].pass).toBe(10);
    // The head, then each snapshot: the head's own matches it, the others are in its log.
    expect(r.counts.ledger.pass).toBe(5);
    expect(r.snapshots.map((a) => [a.anchored, a.via])).toEqual([
      ...Array(3).fill(["anchored", "log"]),
      ["anchored", "declaration"],
    ]);
    expect(r.counts["feed.etag"].pass).toBeGreaterThanOrEqual(2);
    expect(r.counts.correction.fail).toBe(0);
  });

  it("passes without a since cursor and skips the ledger when not asked", async () => {
    server.model = await buildModel(server.base);
    const r = await validateFeed({ baseUrl: `${server.base}/.well-known/canton-asset-feed.json` });
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.counts.ledger.skip).toBe(1);
    expect(r.snapshots.length).toBeGreaterThan(0);
    expect(r.snapshots.every((a) => a.anchored === "unchecked")).toBe(true);
    // The newest page holds the latest snapshot; the archive brings the rest of its date.
    expect(r.stats.items).toBe(3);
  });

  it("fails a bad signature", async () => {
    const model = await buildModel(server.base);
    const item = must(must(model.snapshots[0]).items[1]);
    const sig = must(item.signature).sig;
    item.signature = { ...must(item.signature), sig: (sig[0] === "A" ? "B" : "A") + sig.slice(1) };
    const r = await validate(model);
    expectFailure(r, "item.signature", /bad signature/);
  });

  it("does not read the methodology URL of an item whose signature fails", async () => {
    let hits = 0;
    const other = createServer((_req, res) => {
      hits++;
      res.end("{}");
    });
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    try {
      const { port } = other.address() as AddressInfo;
      const model = await buildModel(server.base);
      const item = must(must(model.snapshots[0]).items[1]);
      item.evidence = { ...item.evidence, methodology: `http://127.0.0.1:${port}/m.json` };
      const r = await validate(model);
      expectFailure(r, "item.signature", /bad signature/);
      expect(hits).toBe(0);
      expect(r.findings.some((f) => f.check === "item.methodology" && f.status === "skip")).toBe(
        true,
      );
    } finally {
      await new Promise((done) => other.close(done));
    }
  });

  it("fails an item whose bytes do not reach its root (wrong root)", async () => {
    const model = await buildModel(server.base);
    const snap = must(model.snapshots[1]);
    const tampered: CadfItem = { ...must(snap.items[0]), value: "999" };
    snap.items[0] = await signItem(tampered, keyA); // validly signed, but not what was committed
    const r = await validate(model);
    expectFailure(r, "item.anchor", /wrong root: inclusion path does not reach the root/);
    expectFailure(r, "declaration", /root rebuilt from the items/);
  });

  it("fails a declaration whose archived root differs from the items' anchors", async () => {
    const model = await buildModel(server.base);
    must(model.snapshots[0]).declaration.merkle_root = sha256Hex(utf8("another root"));
    const r = await validate(model);
    expectFailure(r, "declaration", /wrong root: anchor names/);
  });

  it("fails a company-level item", async () => {
    const methodology = fixtureMethodology([
      {
        ...must(fixtureMethodology().metrics[0]),
        key: "equity-aggregate/valuation_usd",
        unit: "usd",
        source_key: "fixture.valuation",
        dimensions: { company: "acme" },
      },
    ]);
    const model = await buildModel(server.base, {
      methodology,
      extraFromDay2: [
        {
          metric: "equity-aggregate/valuation_usd",
          value: "250000000",
          dimensions: { company: "acme" },
        },
      ],
    });
    const r = await validate(model);
    expectFailure(r, "item.profile", /dimension 'company' is not declared by profile/);
    // Everything else about the item is valid: only the profile rule catches it.
    expect(fails(r).every((f) => f.check === "item.profile")).toBe(true);
  });

  it("fails items signed with a key discovery does not publish (missing key)", async () => {
    const model = await buildModel(server.base, { signer: keyB, discoveryKeys: [keyA] });
    const r = await validate(model);
    expectFailure(r, "item.signature", /signing key fixture-key-b is not published/);
  });

  it("passes the archived declarations the head advanced past, and fails an archived head", async () => {
    const model = await buildModel(server.base);
    const earlier = must(model.snapshots[1]).declaration.contract_id;
    expect(model.ledger.get(earlier)?.status).toBe("archived");
    const cid = must(model.snapshots[3]).declaration.contract_id;
    model.ledger.set(cid, { status: "archived", template_id: TEMPLATE_ID });
    const r = await validate(model, { ledger: true });
    expectFailure(r, "ledger", /archived/);
    expect(fails(r).filter((f) => f.subject === cid).length).toBeGreaterThan(0);
    expect(r.snapshots.every((a) => a.anchored === "not_anchored")).toBe(true);
  });

  it("couldn't check a snapshot whose ledger lookup failed", async () => {
    const model = await buildModel(server.base);
    server.model = model;
    // The head: every other snapshot is checked through it.
    const cid = must(model.snapshots[3]).declaration.contract_id;
    const ledger = modelLedger(() => server.model);
    const r = await validateFeed({
      baseUrl: server.base,
      since: "start",
      ledger: {
        ...ledger,
        async fetchDeclaration(contractId, context) {
          if (contractId === cid) throw new Error("connection reset");
          return ledger.fetchDeclaration(contractId, context);
        },
      },
    });
    expectFailure(r, "ledger", /ledger lookup failed: connection reset/);
    expect(r.snapshots.find((a) => a.contract_id === cid)).toMatchObject({
      anchored: "unchecked",
      detail: "the ledger lookup failed",
    });
  });

  it("fails a ledger declaration with another root", async () => {
    const model = await buildModel(server.base);
    const entry = must(model.ledger.get(must(model.snapshots[3]).declaration.contract_id));
    if (entry.status !== "active") throw new Error("fixture");
    entry.declaration = { ...entry.declaration, merkleRoot: sha256Hex(utf8("x")) };
    const r = await validate(model, { ledger: true });
    expectFailure(r, "ledger", /wrong root: ledger has/);
  });

  it("fails a server that ignores If-None-Match", async () => {
    const model = await buildModel(server.base);
    model.ignoreIfNoneMatch = true;
    const r = await validate(model);
    expectFailure(r, "feed.etag", /expected 304/);
  });

  it("fails overlapping pages", async () => {
    const model = await buildModel(server.base);
    model.overlappingPages = true;
    const r = await validate(model);
    expectFailure(r, "feed.paging", /already served on an earlier page/);
  });

  it("fails a page that says has_more false while more items follow", async () => {
    const model = await buildModel(server.base);
    model.falseHasMore = true;
    const r = await validate(model);
    expectFailure(r, "feed.paging", /said has_more false, but polling its next returned/);
  });

  it("fails a methodology that does not hash to the items' methodology_sha256", async () => {
    const model = await buildModel(server.base);
    const [path, text] = must([...model.methodologies][0]);
    const changed = JSON.parse(text) as { description: string };
    changed.description = "edited after publication";
    model.methodologies.set(path, canonicalize(changed));
    const r = await validate(model);
    expectFailure(r, "item.methodology", /methodology hash does not resolve/);
  });

  it("fails each item whose methodology is another feed's, and reports it for the URL", async () => {
    const model = await buildModel(server.base, {
      methodology: { ...fixtureMethodology(), feed_id: "other-feed" },
    });
    const r = await validate(model);
    const failed = fails(r);
    expect(
      failed.filter(
        (f) => f.check === "methodology" && /feed_id other-feed is not/.test(f.message),
      ),
    ).toHaveLength(1);
    const items = failed.filter((f) => f.check === "item.methodology");
    expect(items.length).toBeGreaterThan(0);
    expect(
      items.every((f) => /methodology feed_id other-feed is not example-equity/.test(f.message)),
    ).toBe(true);
    expect(new Set(items.map((f) => f.subject)).size).toBe(items.length);
  });

  it("fails a correction that names no replaced item", async () => {
    const model = await buildModel(server.base);
    const correction = must(model.snapshots[2]);
    // A stray supersedes link: revision 2 must supersede revision 1.
    correction.declaration.supersedes = must(model.snapshots[0]).declaration.contract_id;
    const r = await validate(model);
    expectFailure(r, "archive", /supersedes/);
  });

  it("fails a correction of an item no earlier snapshot of the date holds", async () => {
    const model = await buildModel(server.base);
    const original = must(model.snapshots[1]);
    original.items = original.items.filter((i) => i.metric !== "example.com/registers_count");
    const r = await validate(model);
    expectFailure(r, "correction", /which no earlier revision holds/);
  });

  it("requires an item for every leaf, whatever else the archive lists", async () => {
    const { snapshot } = await buildSnapshot(server.base, fixtureMethodology(), {
      asOf: "2027-01-01T00:00:00Z",
      values: [
        { metric: "example.com/registers_count", value: "5" },
        { metric: "example.com/issuers_count", value: "6" },
      ],
    });
    const [first, last] = snapshot.items;
    if (!first || !last) throw new Error("two items expected");
    const padding_leaves = [itemLeafHash(last, last.evidence.anchor?.leaf_salt ?? "")];
    expect(snapshotRootErrors({ ...snapshot, items: [first], ...{ padding_leaves } })).toEqual([
      "the items make 1 leaves; the declaration says tree_size 2",
    ]);
  });

  it("fails a document with a JSON number or a duplicate member", async () => {
    const model = await buildModel(server.base);
    const text = canonicalize(model.discovery);
    model.rawOverrides = new Map([
      [
        "/.well-known/canton-asset-feed.json",
        text.replace('"observer_parties":[]', '"observer_parties":[],"x":1'),
      ],
    ]);
    expectFailure(await validate(model), "discovery", /no numbers/);
    model.rawOverrides.set(
      "/.well-known/canton-asset-feed.json",
      text.replace('"network":"devnet"', '"network":"devnet","network":"mainnet"'),
    );
    expectFailure(await validate(model), "discovery", /duplicate/);
  });
});

describe("an archived snapshot (VERIFY, Check a snapshot)", () => {
  const first = async () => must((await buildModel(server.base)).snapshots[0]);

  it("fails with an item id listed twice, though the tree rebuilds", async () => {
    const s = await first();
    const item = must(s.items[0]);
    const anchor = must(item.evidence.anchor);
    const leaf = itemLeafHash(item, anchor.leaf_salt);
    const twice: ArchiveSnapshot = {
      ...s,
      items: ["0", "1"].map((leaf_index) => ({
        ...item,
        evidence: { ...item.evidence, anchor: { ...anchor, leaf_index } },
      })),
      declaration: { ...s.declaration, tree_size: "2", merkle_root: merkleRoot([leaf, leaf]) },
    };
    expect(snapshotRootErrors(twice)).toEqual([`item ${item.item_id} is listed more than once`]);
  });
});

describe("profile rules", () => {
  const profiles = bundledProfiles();
  const base = async () => must(must((await buildModel(server.base)).snapshots[0]).items[0]);

  it("accept an aggregate equity item", async () => {
    expect(checkItemProfile(await base(), profiles).errors).toEqual([]);
  });

  it("reject a single-security asset and record aggregation", async () => {
    const item = await base();
    const bad: CadfItem = {
      ...item,
      asset: { id_scheme: "isin", id: "US0000000000", asset_class: "equity" },
      privacy: { ...item.privacy, aggregation: "record" },
    };
    const errors = checkItemProfile(bad, profiles).errors.join("\n");
    expect(errors).toMatch(/names a single security/);
    expect(errors).toMatch(/aggregation 'record'/);
  });

  it("warn of a holder dimension on an extension metric, and reject an unknown profile key", async () => {
    const item = await base();
    expect(
      checkItemProfile(
        { ...item, metric: "example.com/flows", dimensions: { holder: "h1" } },
        profiles,
      ),
    ).toMatchObject({ errors: [], warnings: [expect.stringMatching(/may identify a holder/)] });
    expect(
      checkItemProfile({ ...item, metric: "equity-aggregate/share_price" }, profiles).errors.join(),
    ).toMatch(/not a key of profile/);
  });

  it("report, not crash on, a dimension named like an Object.prototype member", async () => {
    const item = await base();
    for (const k of ["constructor", "toString", "__proto__"]) {
      const result = checkItemProfile(
        { ...item, metric: "example.com/flows", dimensions: { [k]: "x" } },
        profiles,
      );
      expect(result.errors).toEqual([]);
    }
  });

  it("parse profiles strictly: no duplicate members, no JSON numbers", () => {
    const text = readFileSync(
      new URL("../spec/profiles/equity-aggregate/profile.json", import.meta.url),
      "utf8",
    );
    expect(() => parseProfile(text)).not.toThrow();
    expect(() => parseProfile(text.replace(/^\{/, '{"version":"9",'))).toThrow(/duplicate/);
    expect(() => parseProfile(text.replace(/^\{/, '{"x":1,'))).toThrow(/numbers/);
  });

  it("compare a profile key's kind with the item's period", async () => {
    const item = await base();
    const period = { period_start: "2026-12-31T00:00:00Z", period_end: "2027-01-01T00:00:00Z" };
    const issued = { ...item, metric: "equity-aggregate/shares_issued", unit: "shares" };
    expect(checkItemProfile({ ...issued, ...period }, profiles).errors).toEqual([]);
    expect(checkItemProfile(issued, profiles).errors).toEqual([
      "equity-aggregate/shares_issued is a flow and needs period_start and period_end",
    ]);
    expect(
      checkItemProfile({ ...item, metric: "equity-aggregate/holders_count", ...period }, profiles)
        .errors,
    ).toEqual(["equity-aggregate/holders_count is a point and must not carry a period"]);
  });

  it("accept any asset class and venue under the market profile", async () => {
    const item = await base();
    const traded = {
      ...item,
      profile: "market/0.1",
      metric: "market/volume_traded",
      unit: "usd",
      period_start: "2026-12-31T00:00:00Z",
      period_end: "2027-01-01T00:00:00Z",
    };
    const { asset_class: _, ...unclassed } = item.asset;
    const assets = ["commodity", "equity", "stablecoin"].map((asset_class) => ({
      ...item.asset,
      asset_class,
    }));
    for (const asset of [unclassed, ...assets]) {
      const result = checkItemProfile(
        { ...traded, asset, dimensions: { venue: "example-venue" } },
        profiles,
      );
      expect(result).toMatchObject({ known: true, errors: [] });
    }
    expect(checkItemProfile({ ...traded, dimensions: {} }, profiles).errors).toEqual([
      "market/volume_traded needs dimension venue (profile market/0.1)",
    ]);
  });

  it("accept extension keys outside the profile vocabulary", async () => {
    const item = await base();
    for (const metric of [
      "example.com/issuers_count",
      "example.org/canton_traffic_cc_spent",
      "data.example-registry.co.uk/ledger_transactions_count",
    ]) {
      // Any unit, kind and dimension: the methodology, not the profile, defines them.
      const r = checkItemProfile(
        {
          ...item,
          metric,
          unit: "cc",
          dimensions: { series: "traffic" },
          period_start: "2026-12-31T00:00:00Z",
          period_end: "2027-01-01T00:00:00Z",
        },
        profiles,
      );
      expect(r.errors).toEqual([]);
    }
  });

  it("still apply disclosure rules to extension keys", async () => {
    const item = await base();
    const ext = { ...item, metric: "example.com/registers_count" };
    for (const [bad, re] of [
      [{ ...ext, privacy: { ...ext.privacy, aggregation: "asset" as const } }, /aggregation/],
      [{ ...ext, privacy: { ...ext.privacy, suppression: "" } }, /release rule/],
      [
        { ...ext, asset: { id_scheme: "isin" as const, id: "US0", asset_class: "equity" } },
        /single security/,
      ],
    ] as const) {
      expect(checkItemProfile(bad, profiles).errors.join("\n")).toMatch(re);
    }
  });

  it("reject malformed metric keys", async () => {
    const item = await base();
    for (const metric of [
      "example/registers_count",
      "Example.com/registers_count",
      "example..com/registers_count",
      "-example.com/registers_count",
      "example-.com/registers_count",
      "example.com./registers_count",
      "example.123/registers_count",
      "example.com/Cap_tables",
      "example.com/a/b",
      "example.com/",
    ]) {
      expect(isExtensionKey(metric)).toBe(false);
      expect(checkItemProfile({ ...item, metric }, profiles).errors.join()).toMatch(
        /neither profile|not a key of profile/,
      );
    }
  });

  it("hold profile keys to the profile's units, kinds and dimensions", async () => {
    const item = await base();
    const outstanding = {
      ...item,
      metric: "equity-aggregate/shares_outstanding",
      unit: "shares",
      dimensions: { class_type: "preferred" },
    };
    expect(checkItemProfile(outstanding, profiles).errors).toEqual([]);
    expect(checkItemProfile({ ...outstanding, dimensions: {} }, profiles).errors.join()).toMatch(
      /needs dimension class_type/,
    );
    expect(
      checkItemProfile(
        { ...outstanding, dimensions: { class_type: "warrant" } },
        profiles,
      ).errors.join(),
    ).toMatch(/not an allowed value/);
    expect(checkItemProfile({ ...outstanding, unit: "count" }, profiles).errors.join()).toMatch(
      /unit count/,
    );
    expect(
      checkItemProfile(
        { ...item, metric: "equity-aggregate/shares_issued", unit: "shares" },
        profiles,
      ).errors.join(),
    ).toMatch(/is a flow/);
    for (const metric of [
      "equity-aggregate/issuers_count",
      "equity-aggregate/registers_count",
      "equity-aggregate/products_count",
    ]) {
      expect(checkItemProfile({ ...item, metric }, profiles).errors.join()).toMatch(
        /not a key of profile/,
      );
    }
  });

  it("refuse a profile that lists an extension key", () => {
    const p = JSON.parse(
      readFileSync(
        new URL("../spec/profiles/equity-aggregate/profile.json", import.meta.url),
        "utf8",
      ),
    );
    p.metrics.push({ ...p.metrics[0], key: "example.com/x" });
    expect(() => parseProfile(JSON.stringify(p))).toThrow(/extension keys live outside profiles/);
  });

  it("warn on an unknown profile", async () => {
    const r = checkItemProfile({ ...(await base()), profile: "bonds/0.1" }, profiles);
    expect(r.known).toBe(false);
    expect(r.warnings.join()).toMatch(/not known/);
  });
});

/**
 * Runs the publisher through three dates and a correction of one of them, in
 * the given mode, and serves the archived snapshots and ledger declarations.
 */
async function publisherRunModel(
  mode: "root" | "full",
  ledgerOptions: MemoryLedgerOptions = {},
  serveDisclosureReference = true,
): Promise<{
  model: FeedModel;
  declarations: number;
  ledger: MemoryLedger;
}> {
  const methodology = parseMethodology(
    readFileSync(new URL("../spec/examples/methodology.json", import.meta.url), "utf8"),
  );
  const clock = new ManualClock("2027-01-05T00:31:00Z");
  const store = new MemoryStore();
  const ledger = new MemoryLedger(clock, ledgerOptions);
  const archive = new MemoryArchive();
  let salt = 0;
  const count = (b: number) => fixtureSource((_k, asOf) => String(b + Number(asOf.slice(8, 10))));
  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode,
      schedule: { every: "P1D", from: "2027-01-02T00:00:00Z" },
      methodologyUrl: (name) => `${server.base}/methodology/${name}`,
      observers: [],
      serveDisclosureReference: serveDisclosureReference,
    },
    adapters: {
      sources: {
        "example.issuers": count(40),
        "example.registers": count(30),
        dated_list: datedListSource,
        "example.valuations": count(900_000_000),
        "example.holders": count(12_000),
        "example.share_issuances": dailySumSource((_k, asOf) =>
          String(1_000 + 10 * Number(asOf.slice(8, 10))),
        ),
        "example.transactions": dailySumSource(() => "3"),
      },
      store,
      ledger,
      signer: keyA,
      archive,
      clock,
      salt: () => sha256Hex(utf8(`run-salt-${salt++}`)),
    },
  };
  const results = await runThrough(ctx, "2027-01-04T00:00:00Z");
  clock.advance(1000);
  await runCorrection(ctx, "2027-01-03T00:00:00Z", ["example.com/registers_count"]);
  const published = [...results.filter((x) => x.status === "published").map((x) => x.key)];
  published.push({ feed_id: methodology.feed_id, as_of: "2027-01-03T00:00:00Z", revision: 2 });
  const snapshots = published.map((k) => JSON.parse(must(archive.text(archiveSnapshotKey(k)))));
  const model: FeedModel = {
    discovery: await discoveryFor(server.base, methodology, [keyA]),
    methodologies: new Map([[`/methodology/${methodology.name}`, canonicalize(methodology)]]),
    snapshots,
    ledger: new Map(
      ledger.declarations.map((d) => [
        d.ref.contract_id,
        {
          status: d.active ? ("active" as const) : ("archived" as const),
          template_id: TEMPLATE_ID,
          signatories: [PARTY],
          declaration: {
            publisher: PARTY,
            observers: d.args.observers,
            feedId: d.args.feed_id,
            asOf: d.args.as_of,
            specVersion: d.args.spec_version,
            profiles: d.args.profiles,
            methodologyHash: d.args.methodology_sha256,
            mode: d.args.mode === "full" ? ("Full" as const) : ("Root" as const),
            merkleRoot: d.args.merkle_root,
            items: d.args.items,
            signingKeyId: d.args.signing_key_id,
            revision: d.args.revision,
            supersedes: d.args.supersedes,
            history: d.args.history,
          },
        },
      ]),
    ),
    log: must(
      publishedLogOf(await store.loadLog(methodology.feed_id), store.list(methodology.feed_id)),
    ),
    pageSize: 5,
  };
  must(model.discovery.feeds[0]).feed_id = methodology.feed_id;
  must(model.discovery.feeds[0]).mode = mode;
  return { model, declarations: published.length, ledger };
}

/** The snapshot of the feed's head: the one active declaration, through which the rest are checked. */
function headSnapshot(model: FeedModel) {
  const cid = must(model.log?.entries.at(-1)).contractId;
  return must(model.snapshots.find((s) => s.declaration.contract_id === cid));
}

describe("a publisher run passes validation", () => {
  it("serves runThrough output and a correction, and validates them", async () => {
    const { model, declarations } = await publisherRunModel("root");
    const r = await validate(model, { ledger: true });
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.stats.declarations).toBe(declarations);
  });

  it("validates a full-mode feed, whose declarations carry every leaf", async () => {
    const { model, declarations } = await publisherRunModel("full");
    const head = headSnapshot(model);
    expect(head.declaration.mode).toBe("full");
    expect(must(head.items[0]).evidence.anchor?.mode).toBe("full");
    const entry = must(model.ledger.get(head.declaration.contract_id));
    if (entry.status !== "active") throw new Error("fixture declaration is not active");
    expect(entry.declaration.mode).toBe("Full");
    expect(entry.declaration.items.length).toBe(Number(head.declaration.tree_size));
    const r = await validate(model, { ledger: true });
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.stats.declarations).toBe(declarations);
  });

  it("says that it did not decode the created-event blobs it did not read from the ledger", async () => {
    const { model, declarations } = await publisherRunModel("full");
    const notes = async (ledger: boolean) => {
      const r = await validate(model, { ledger });
      expect(r.ok).toBe(true);
      return r.findings.filter((f) => f.check === "declaration" && f.status === "skip");
    };
    expect(await notes(false)).toMatchObject([
      { message: expect.stringMatching(new RegExp(`blob of ${declarations} full-mode snapshot`)) },
    ]);
    // This ledger still holds the head, whose items it compares, and no archived declaration.
    expect(await notes(true)).toMatchObject([
      { message: expect.stringContaining(`blob of ${declarations - 1} full-mode`) },
    ]);
    const root = await validate((await publisherRunModel("root")).model, {});
    expect(root.findings.some((f) => f.check === "declaration")).toBe(false);
  });

  it("fails a full-mode declaration whose entries differ from the served items", async () => {
    const { model } = await publisherRunModel("full");
    const entry = must(model.ledger.get(headSnapshot(model).declaration.contract_id));
    if (entry.status !== "active") throw new Error("fixture declaration is not active");
    const items = [...entry.declaration.items];
    items[0] = `${"0".repeat(64)}:${must(items[0]).split(":").slice(1).join(":")}`;
    entry.declaration = { ...entry.declaration, items };
    expectFailure(
      await validate(model, { ledger: true }),
      "ledger",
      /full-mode items differ from the served items/,
    );
  });

  it("fails a root-mode declaration that carries items", async () => {
    const { model } = await publisherRunModel("root");
    const entry = must(model.ledger.get(headSnapshot(model).declaration.contract_id));
    if (entry.status !== "active") throw new Error("fixture declaration is not active");
    entry.declaration = { ...entry.declaration, items: ["00:"] };
    expectFailure(
      await validate(model, { ledger: true }),
      "ledger",
      /a root-mode declaration carries items/,
    );
  });
});

/** A placeholder checking party for tests only: neither the publisher nor an observer. */
const CHECKER = `example-checker::1220${"cd".repeat(32)}`;

/**
 * A fake participant that knows the run's declarations (blob, template,
 * synchronizer and create arguments, from the model's ledger) and answers
 * disclosure checks of them.
 */
function disclosureLedgerFor(model: FeedModel, ledger: MemoryLedger): FakeDisclosureLedger {
  const fake = new FakeDisclosureLedger();
  fake.hosted.add(CHECKER);
  for (const d of ledger.declarations) {
    const entry = must(model.ledger.get(d.ref.contract_id));
    if (entry.status !== "active" && entry.status !== "archived") continue;
    fake.contracts.set(d.ref.contract_id, {
      blob: d.ref.created_event_blob,
      templateId: d.ref.template_id ?? TEMPLATE_ID,
      synchronizerId: d.ref.synchronizer_id ?? "example-synchronizer::1220test",
      active: entry.status === "active",
      declaration: must(entry.declaration),
    });
  }
  return fake;
}

async function validateByDisclosure(model: FeedModel, fake: FakeDisclosureLedger) {
  server.model = model;
  return validateFeed({
    baseUrl: server.base,
    since: "start",
    ledger: disclosureDeclarationFetcher({
      url: "http://ledger.invalid",
      checker: CHECKER,
      fetchImpl: fake.fetch,
    }),
  });
}

describe("the ledger check through explicit disclosure", () => {
  it("passes a publisher run, checking every declaration as a party that is not an observer", async () => {
    const { model, declarations, ledger } = await publisherRunModel("root", {
      templateId: TEMPLATE_ID,
      synchronizerId: "example-synchronizer::1220test",
    });
    const first = must(model.snapshots[0]).declaration;
    expect(first.template_id).toBe(TEMPLATE_ID);
    expect(first.synchronizer_id).toBe("example-synchronizer::1220test");
    const fake = disclosureLedgerFor(model, ledger);
    const r = await validateByDisclosure(model, fake);
    if (!r.ok) throw new Error(formatReport(r));
    // The head, then each snapshot through it: the disclosure check runs once, on the head.
    expect(r.counts.ledger.pass).toBe(declarations + 1);
    expect(fake.seen.map((x) => x.body.commands.disclosedContracts?.[0]?.contractId)).toEqual([
      headSnapshot(model).declaration.contract_id,
    ]);
    expect(r.findings.filter((f) => f.check === "ledger" && f.status === "warn")).toEqual([]);
  });

  it("passes a full-mode run", async () => {
    const { model, declarations, ledger } = await publisherRunModel("full", {
      templateId: TEMPLATE_ID,
      synchronizerId: "example-synchronizer::1220test",
    });
    const r = await validateByDisclosure(model, disclosureLedgerFor(model, ledger));
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.counts.ledger.pass).toBe(declarations + 1);
  });

  it("fails a declaration whose package it cannot confirm: the archive serves no template id", async () => {
    const { model, ledger } = await publisherRunModel("root");
    expect(must(model.snapshots[0]).declaration.template_id).toBeUndefined();
    expectFailure(
      await validateByDisclosure(model, disclosureLedgerFor(model, ledger)),
      "ledger",
      /package is not confirmed .*feed serves no template_id/,
    );
  });

  it("fails a declaration created under a package that is not a release, though the pinned check passes", async () => {
    const unknown = `${"9".repeat(64)}:Cadf.Declaration:CadfDeclaration`;
    const { model, ledger } = await publisherRunModel("root", { templateId: unknown });
    const fake = disclosureLedgerFor(model, ledger);
    expectFailure(
      await validateByDisclosure(model, fake),
      "ledger",
      new RegExp(`package id ${"9".repeat(64)} is not a released cadf-declaration`),
    );
    // Each check still ran the released check package, not the creation package.
    for (const s of fake.seen) {
      expect(s.body.commands.packageIdSelectionPreference).toEqual([CADF_CHECK_PACKAGE_ID]);
    }
  });

  it("passes a declaration created under a released version other than the one discovery pins", async () => {
    // Discovery pins a newer release this validator does not know yet; the publisher's earlier
    // declarations keep the released package that created them.
    const released = `${CADF_CHECK_PACKAGE_ID}:Cadf.Declaration:CadfDeclaration`;
    const { model, declarations, ledger } = await publisherRunModel("root", {
      templateId: released,
    });
    model.discovery.declaration_template.package_id = "8".repeat(64);
    const r = await validateByDisclosure(model, disclosureLedgerFor(model, ledger));
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.counts.ledger.pass).toBe(declarations + 1);
  });

  it("serves template and synchronizer ids only when the publisher opts in", async () => {
    const { model, ledger } = await publisherRunModel(
      "root",
      { templateId: TEMPLATE_ID, synchronizerId: "example-synchronizer::1220test" },
      false,
    );
    expect(must(ledger.declarations[0]).ref.template_id).toBe(TEMPLATE_ID);
    const first = must(model.snapshots[0]).declaration;
    expect(first.template_id).toBeUndefined();
    expect(first.synchronizer_id).toBeUndefined();
  });

  it("reports declarations the publisher's participant cannot check by disclosure as not checked", async () => {
    const { model, declarations, ledger } = await publisherRunModel("root", {
      templateId: TEMPLATE_ID,
    });
    const fake = disclosureLedgerFor(model, ledger);
    fake.failWith = { status: 400, body: { code: "PACKAGE_NOT_VETTED_BY_RECIPIENTS" } };
    const r = await validateByDisclosure(model, fake);
    expect(r.counts.ledger.fail).toBe(0);
    // The head and each snapshot through it, and the fork check route B cannot run.
    expect(r.counts.ledger.skip).toBe(declarations + 2);
  });

  it("reports declarations as not checked from Canton's routing refusal of an unvetted check package", async () => {
    const { model, declarations, ledger } = await publisherRunModel("root", {
      templateId: TEMPLATE_ID,
    });
    const fake = disclosureLedgerFor(model, ledger);
    // The publisher's participant vets no check package: routing refuses before submission.
    fake.vetted.clear();
    const r = await validateByDisclosure(model, fake);
    expect(r.counts.ledger.fail).toBe(0);
    // The head and each snapshot through it, and the fork check route B cannot run.
    expect(r.counts.ledger.skip).toBe(declarations + 2);
  });

  it("fails a head the publisher archived", async () => {
    const { model, ledger } = await publisherRunModel("root", { templateId: TEMPLATE_ID });
    const fake = disclosureLedgerFor(model, ledger);
    must(fake.contracts.get(headSnapshot(model).declaration.contract_id)).active = false;
    expectFailure(
      await validateByDisclosure(model, fake),
      "ledger",
      /refused the check \(LOCAL_VERDICT_INACTIVE_CONTRACTS\)/,
    );
  });

  it("fails a served head blob that is not the head's", async () => {
    const { model, ledger } = await publisherRunModel("root", { templateId: TEMPLATE_ID });
    const fake = disclosureLedgerFor(model, ledger);
    // The log document serves the head's blob; another declaration's in its place.
    must(model.log).head.createdEventBlob = must(model.snapshots[0]).declaration.created_event_blob;
    expectFailure(
      await validateByDisclosure(model, fake),
      "ledger",
      /DISCLOSED_CONTRACT_AUTHENTICATION_FAILED/,
    );
  });

  it("fails a declaration whose facts on the ledger differ from the archive", async () => {
    const { model, ledger } = await publisherRunModel("root", { templateId: TEMPLATE_ID });
    const fake = disclosureLedgerFor(model, ledger);
    const contract = must(fake.contracts.get(headSnapshot(model).declaration.contract_id));
    contract.declaration = { ...contract.declaration, merkleRoot: "f".repeat(64) };
    expectFailure(await validateByDisclosure(model, fake), "ledger", /wrong root: ledger has/);
  });
});

describe("ledger JSON API fetcher", () => {
  const arg = {
    publisher: PARTY,
    observers: [],
    feedId: "example-equity",
    asOf: "2027-01-02T00:00:00Z",
    specVersion: "0.6",
    profiles: ["equity-aggregate/0.1"],
    methodologyHash: "a".repeat(64),
    mode: "Root",
    merkleRoot: "b".repeat(64),
    items: [],
    signingKeyId: "k",
    supersedes: null,
  };

  it("normalizes a create argument", () => {
    expect(parseDeclarationArgument(arg).mode).toBe("Root");
    expect(parseDeclarationArgument({ ...arg, supersedes: { Some: "00ab" } }).supersedes).toBe(
      "00ab",
    );
    expect(() => parseDeclarationArgument({ ...arg, mode: "Other" })).toThrow();
  });

  it("reads active, archived and missing contracts, with the bearer token and publisher filter", async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const responses: Record<string, [number, unknown]> = {
      active: [
        200,
        {
          created: {
            createdEvent: {
              templateId: TEMPLATE_ID,
              signatories: [PARTY],
              createArgument: arg,
              offset: 5,
            },
            synchronizerId: "s",
          },
        },
      ],
      archived: [
        200,
        {
          archived: { archivedEvent: { templateId: TEMPLATE_ID, offset: 9 }, synchronizerId: "s" },
        },
      ],
      missing: [404, { code: "CONTRACT_EVENTS_NOT_FOUND" }],
    };
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/v2/updates/update-by-offset"))
        return Response.json({
          update: {
            Transaction: { value: { updateId: "1220u", recordTime: "2027-01-02T00:31:00Z" } },
          },
        });
      const body = JSON.parse(String(init.body)) as { contractId: string };
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body });
      const [status, payload] = must(responses[body.contractId]);
      return new Response(JSON.stringify(payload), { status });
    }) as typeof fetch;
    const f = jsonApiDeclarationFetcher({
      url: "http://ledger.invalid/",
      token: async () => "t0k",
      fetchImpl,
    });
    // The observer read uses only the contract id; the served reference is for the disclosure check.
    const declaration: ArchiveDeclaration = {
      contract_id: "active",
      update_id: "1220u",
      record_time: "2027-01-02T00:31:00Z",
      mode: "root",
      merkle_root: "b".repeat(64),
      tree_size: "1",
      created_event_blob: null,
      supersedes: null,
      log_index: "0",
      history: { size: "1", root: "c".repeat(64), previous: null },
    };
    const ctx = { publisher_party: PARTY, declaration };
    const active = await f.fetchDeclaration("active", ctx);
    expect(active).toMatchObject({
      status: "active",
      created: { update_id: "1220u", record_time: "2027-01-02T00:31:00Z" },
    });
    expect((await f.fetchDeclaration("archived", ctx)).status).toBe("archived");
    expect((await f.fetchDeclaration("missing", ctx)).status).toBe("not_found");
    expect(must(seen[0]).url).toBe("http://ledger.invalid/v2/events/events-by-contract-id");
    expect(must(seen[0]).auth).toBe("Bearer t0k");
    expect(
      Object.keys(
        (must(seen[0]).body as { eventFormat: { filtersByParty: object } }).eventFormat
          .filtersByParty,
      ),
    ).toEqual([PARTY]);
  });
});

describe("a methodology URL shared by feeds", () => {
  it("fails each feed the methodology is not for, once, even when it was read for another", async () => {
    const text = canonicalize(
      JSON.parse(
        readFileSync(new URL("../spec/examples/methodology.json", import.meta.url), "utf8"),
      ),
    );
    const url = "https://feeds.example/methodology/shared";
    const s = new Session({
      baseUrl: "https://feeds.example",
      http: {
        get: async () => ({
          status: 200,
          header: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null),
          body: text,
        }),
      },
    });
    await loadMethodology(s, url, "example-equity");
    expect(s.r.failures).toBe(0);
    await loadMethodology(s, url, "other-feed");
    await loadMethodology(s, url, "other-feed");
    const failed = s.r.findings.filter((f) => f.status === "fail");
    expect(failed.map((f) => [f.check, f.message])).toEqual([
      ["methodology", "methodology feed_id example-equity is not other-feed"],
    ]);
  });
});

describe("flows", () => {
  const SHIPPED = "example.com/widgets_shipped";
  const flowMethodology = (
    rule: NonNullable<Methodology["metrics"][number]["rule"]> = {},
    seriesStart = "2027-01-01T00:00:00Z",
  ) =>
    fixtureMethodology([
      {
        key: SHIPPED,
        kind: "flow",
        unit: "count",
        profile: "equity-aggregate/0.1",
        source_key: "fixture.widgets",
        description: "Widgets shipped in the period, for the fixture.",
        dimensions: {},
        asset: FIXTURE_ASSET,
        aggregation: "publisher",
        tags: ["publisher"],
        series_start: seriesStart,
        rule,
      },
    ]);
  type Value = SnapshotSpec["values"][number];
  const point: Value = { metric: "example.com/registers_count", value: "30" };
  const shipped = (value: string, start: string, end: string, extra: Partial<Value> = {}) => ({
    metric: SHIPPED,
    value,
    period: [start, end] as const,
    ...extra,
  });
  const DAY = (n: number) => `2027-01-0${n}T00:00:00Z`;
  /** Released at day 2, repeated at day 3, released over the two days since at day 4. */
  const series = (): SnapshotSpec[] => [
    { asOf: DAY(1), values: [point] },
    { asOf: DAY(2), values: [point, shipped("4", DAY(1), DAY(2))] },
    {
      asOf: DAY(3),
      values: [point, shipped("4", DAY(1), DAY(2), { releasedAt: "2027-01-02T00:31:00Z" })],
    },
    { asOf: DAY(4), values: [point, shipped("9", DAY(2), DAY(4))] },
  ];

  async function flowModel(
    specs: SnapshotSpec[],
    m: Methodology = flowMethodology(),
    pageSize = 4,
  ): Promise<FeedModel> {
    const built: Awaited<ReturnType<typeof buildSnapshot>>[] = [];
    for (const spec of specs) {
      const r1 = [...built].reverse().find((b) => b.snapshot.as_of === spec.asOf);
      built.push(
        await buildSnapshot(server.base, m, {
          ...spec,
          ...(spec.revision && r1 ? { supersedes: r1.snapshot.declaration.contract_id } : {}),
        }),
      );
    }
    return {
      discovery: await discoveryFor(server.base, m, [keyA]),
      methodologies: new Map([[`/methodology/${m.name}`, canonicalize(m)]]),
      ...logOver(built),
      pageSize,
    };
  }

  const findings = (r: ValidationReport, status: Finding["status"], check: Finding["check"]) =>
    r.findings.filter((f) => f.status === status && f.check === check).map((f) => f.message);
  const id = (asOf: string, revision = 1) =>
    makeItemId({
      feedId: "example-equity",
      metric: SHIPPED,
      asset: FIXTURE_ASSET,
      asOf,
      revision,
    });

  /** The series findings of `series()` with the values of its last snapshot replaced. */
  async function lastShipped(value: SnapshotSpec["values"][number], m?: Methodology) {
    const specs = series();
    must(specs[3]).values = [point, value];
    const r = await validate(await flowModel(specs, m));
    return fails(r).map((f) => [f.check, f.subject, f.message]);
  }

  it("pass a series of releases and holds", async () => {
    const r = await validate(await flowModel(series()));
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.counts.series).toMatchObject({ pass: 1, fail: 0, warn: 0 });
    expect(r.counts["item.period"].fail).toBe(0);
  });

  it("pass a gap between two periods, and a series left out of a snapshot", async () => {
    expect(await lastShipped(shipped("9", DAY(3), DAY(4)))).toEqual([]);
    const specs = series();
    must(specs[2]).values = [point];
    expect(fails(await validate(await flowModel(specs)))).toEqual([]);
  });

  it("fail another value for a release already made (S1)", async () => {
    expect(
      await lastShipped(shipped("5", DAY(1), DAY(2), { releasedAt: "2027-01-02T00:31:00Z" })),
    ).toEqual([
      ["series", id(DAY(4)), `repeats the release of ${id(DAY(2))} with another value or period`],
    ]);
  });

  it("fail two periods that overlap (S3)", async () => {
    expect(await lastShipped(shipped("9", "2027-01-01T12:00:00Z", DAY(4)))).toEqual([
      [
        "series",
        id(DAY(4)),
        `period 2027-01-01T12:00:00Z/${DAY(4)} overlaps ${DAY(1)}/${DAY(2)} in ${id(DAY(2))}`,
      ],
    ]);
  });

  it("fail a release restated without a correction (S4)", async () => {
    expect(await lastShipped(shipped("5", DAY(1), DAY(2)))).toEqual([
      [
        "series",
        id(DAY(4)),
        `restates ${id(DAY(2))} with another released_at, and no correction does`,
      ],
    ]);
  });

  it("fail a series that changes its kind (S5)", async () => {
    const errors = await lastShipped({ metric: SHIPPED, value: "9" });
    expect(errors).toContainEqual(["series", id(DAY(4)), "is a point, and the series is a flow"]);
  });

  it.each<[string, Parameters<typeof flowMethodology>, string[]]>([
    ["series_start", [{}, DAY(2)], [`describes ${DAY(1)}, before series_start ${DAY(2)}`]],
    [
      "lag",
      [{ lag: "PT1H" }],
      [
        `value_as_of ${DAY(2)} is less than PT1H before as_of ${DAY(2)}`,
        `value_as_of ${DAY(4)} is less than PT1H before as_of ${DAY(4)}`,
      ],
    ],
    [
      "schedule",
      [{ schedule: { every: "P3D", from: DAY(1) } }],
      [`value_as_of ${DAY(2)} is not on the schedule P3D from ${DAY(1)}`],
    ],
    [
      "freeze",
      [{ freeze: true }],
      Array(2).fill("is released while its methodology freezes it") as string[],
    ],
  ])("fail a new release against its methodology's %s (S6)", async (_, args, messages) => {
    const r = await validate(await flowModel(series(), flowMethodology(...args)));
    expect(findings(r, "fail", "series")).toEqual(messages);
  });

  it("fail a new release that round_down or never_decrease rules out (S7)", async () => {
    const m = fixtureMethodology();
    must(m.metrics[1]).rule = { never_decrease: true, round_down: "5" };
    const specs = ["30", "31", "25"].map((value, i) => ({
      asOf: DAY(i + 1),
      values: [{ ...point, value }],
    }));
    const r = await validate(await flowModel(specs, m));
    expect(findings(r, "fail", "series")).toEqual([
      "value 31 is not a multiple of round_down 5",
      "value 25 is below 31 before it, under never_decrease",
    ]);
  });

  it("fail an item whose value_as_of is not its period's end (I3)", async () => {
    expect(await lastShipped(shipped("9", DAY(2), DAY(4), { valueAsOf: DAY(3) }))).toContainEqual([
      "item.period",
      id(DAY(4)),
      `value_as_of ${DAY(3)} is not the end of period ${DAY(2)}/${DAY(4)}`,
    ]);
  });

  it("fail a correction that moves its period (I4)", async () => {
    const specs = series();
    specs.splice(2, 0, {
      asOf: DAY(2),
      revision: 2,
      values: [shipped("5", "2027-01-01T12:00:00Z", DAY(2), { replaces: id(DAY(2)) })],
    });
    const r = await validate(await flowModel(specs));
    expect(findings(r, "fail", "correction")).toEqual([
      `correction ${id(DAY(2), 2)} changed the value_as_of or period of ${id(DAY(2))}`,
    ]);
  });

  it("fail a methodology whose holdout names a flow (M3)", async () => {
    const m = flowMethodology();
    must(m.metrics[0]).rule = {
      ...must(m.metrics[0]).rule,
      large_change_holdout: {
        threshold_by: SHIPPED,
        steps: [{ at_least: "0", threshold: "10" }],
        exempt: [],
      },
    };
    const r = await validate(await flowModel(series(), m));
    expect(findings(r, "fail", "methodology")).toEqual([
      `example.com/issuers_count: threshold_by names the flow ${SHIPPED}`,
    ]);
  });

  it("fail, not crash, when a schema-valid duration is longer than any date", async () => {
    const digits = "9".repeat(400);
    for (const lag of ["P1000000000D", `P${digits}D`]) {
      const r = await validate(await flowModel(series(), flowMethodology({ lag })));
      expect(findings(r, "fail", "series")).toHaveLength(2);
    }
    for (const every of [`P${digits}D`, `P${digits}Y`]) {
      const schedule = { every, from: DAY(2) };
      const r = await validate(await flowModel(series(), flowMethodology({ schedule })));
      expect(findings(r, "fail", "series")).toHaveLength(1);
    }
  });

  it("does not check the rule of a release whose earlier snapshots were not read", async () => {
    const specs: SnapshotSpec[] = [2, 3, 4, 5].map((n) => ({
      asOf: DAY(n),
      // Below the release before it, which only the whole series shows.
      values: [{ ...point, value: String(9 - n) }],
    }));
    server.model = await flowModel(specs, fixtureMethodology(), 1);
    expect(findings(await validate(server.model), "fail", "series")).toHaveLength(3);
    // The first page from the start and the newest page: the first and the last snapshot only.
    const r = await validateFeed({ baseUrl: server.base, since: "start", maxPages: 1 });
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.counts.series.fail).toBe(0);
  });
});
