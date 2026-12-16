/**
 * The history log as `src/server` serves it (SPEC.md 9.4, 9.5): the log
 * route, the discovery members, the archive's log members, and the whole
 * path from a publisher run that moves a feed to a log, through the shipped
 * routes, to the validator and the consumer.
 */
import { describe, expect, it } from "vitest";
import {
  discover,
  followFeed,
  ItemStore,
  selectFeed,
  syncFeed,
  verifyArchive,
  verifyLog,
} from "../../src/consumer/index.js";
import { sha256Hex, utf8 } from "../../src/core/bytes.js";
import { parseStrictJson } from "../../src/core/canonical-json.js";
import { logRoot, verifyConsistency, verifyLogInclusion } from "../../src/core/log.js";
import { ed25519SeedSigner } from "../../src/core/signing.js";
import type {
  ArchiveDocument,
  DiscoveryDocument,
  LogConsistencyDocument,
  LogDocument,
  PublicationMode,
} from "../../src/core/types.js";
import {
  dailySumSource,
  datedListSource,
  fixtureSource,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type PublisherContext,
  runCorrection,
  runThrough,
} from "../../src/publisher/index.js";
import { daysBetween } from "../../src/rules/dates.js";
import {
  activeKeyFor,
  bundledMethodologyFrom,
  createFeedHandler,
  DECLARATION_PACKAGE_ID,
  DECLARATION_TEMPLATE,
  type FeedServerContext,
  feedUrls,
  MemoryFeedReader,
  type PublicFeedReader,
  type PublishedLog,
  strongEtag,
} from "../../src/server/index.js";
import { exampleMethodology } from "../../src/testing/index.js";
import {
  type DeclarationFetcher,
  type LedgerDeclaration,
  validateDocument,
  validateFeed,
} from "../../src/validate/index.js";

const BASE_URL = "https://feed.example/cadf";
const PARTY = "example-publisher::1220aaaa";
const FEED_START = "2026-12-27";
const TEMPLATE_ID = `${DECLARATION_PACKAGE_ID}:${DECLARATION_TEMPLATE}`;

interface HistoryFeed {
  ctx: PublisherContext;
  ledger: MemoryLedger;
  store: MemoryStore;
  clock: ManualClock;
  context: FeedServerContext;
  feedId: string;
}

/**
 * The example feed run by the publisher with `history` `keep-active` through
 * `keepActiveThrough` (none when null), then with a log through `through`, and a
 * correction of `correct` after it: a feed moved to a log.
 */
async function historyFeed(args: {
  mode?: PublicationMode;
  keepActiveThrough?: string | null;
  through: string;
  correct?: string;
}): Promise<HistoryFeed> {
  const methodology = exampleMethodology();
  const seed = new Uint8Array(32).fill(5);
  const active = activeKeyFor(
    methodology.feed_id,
    await ed25519SeedSigner("probe", seed).publicKey(),
  );
  const store = new MemoryStore();
  const clock = new ManualClock("2026-12-28T00:31:00Z");
  const ledger = new MemoryLedger(clock, { templateId: TEMPLATE_ID });
  const day = (date: string) => daysBetween(FEED_START, date);
  const count = (base: number) => fixtureSource((_k, date) => String(base + day(date)));
  let salt = 0;
  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: args.mode ?? "root",
      padToTreeSize: 8,
      methodologyUrl: feedUrls(BASE_URL, methodology.feed_id).methodology,
      observers: [],
      feedStart: FEED_START,
      history: "keep-active",
    },
    adapters: {
      sources: {
        "example.issuers": count(41),
        "example.registers": count(37),
        dated_list: datedListSource,
        "example.valuations": count(1_234_567_890),
        "example.holders": count(4_321),
        "example.share_issuances": dailySumSource((_k, date) =>
          String(1_000 + 10 * Number(date.slice(8, 10))),
        ),
        "example.ledger_activity": dailySumSource(() => "3"),
      },
      store,
      ledger,
      signer: ed25519SeedSigner(active.keyId, seed),
      archive: new MemoryArchive(),
      clock,
      salt: () => sha256Hex(utf8(`salt-${salt++}`)),
    },
  };
  if (args.keepActiveThrough) {
    clock.set(new Date(`${args.keepActiveThrough}T23:59:59Z`));
    await runThrough(ctx, args.keepActiveThrough);
  }
  ctx.config.history = "log";
  clock.set(new Date(`${args.through}T23:59:59Z`));
  await runThrough(ctx, args.through);
  if (args.correct) {
    clock.advance(3600_000);
    await runCorrection(ctx, args.correct, ["example.com/companies_onboarded_count"]);
  }
  const context: FeedServerContext = {
    config: {
      network: "devnet",
      publisher: { partyId: PARTY, displayName: "Example Registry", cnsName: null },
      feedTitle: "Example Registry equity aggregates",
      mode: args.mode ?? "root",
      observers: [],
      configuredKeys: [],
      pageSize: 500,
      settleSeconds: 0,
      history: "log",
      serveDisclosureReference: true,
    },
    bundled: bundledMethodologyFrom(methodology),
    reader: MemoryFeedReader.fromStore(store, methodology.feed_id),
    archive: null,
    activeKey: async () => active,
    baseUrl: BASE_URL,
    feedStart: FEED_START,
    now: () => new Date("2027-02-01T00:00:00Z"),
  };
  return { ctx, ledger, store, clock, context, feedId: methodology.feed_id };
}

/** Publishes the next day of `feed` (the day after its newest snapshot). */
async function publishNextDay(feed: HistoryFeed, date: string): Promise<void> {
  feed.clock.set(new Date(`${date}T23:59:59Z`));
  await runThrough(feed.ctx, date);
}

function fetchOver(context: () => FeedServerContext) {
  return (input: string | URL | Request, init?: RequestInit) =>
    createFeedHandler(context(), { basePath: "/cadf" })(new Request(input, init));
}

async function get(context: FeedServerContext, path: string, headers: Record<string, string> = {}) {
  const res = await fetchOver(() => context)(`${BASE_URL}${path}`, { headers });
  return { status: res.status, headers: res.headers, body: await res.text() };
}

async function getJson<T>(context: FeedServerContext, path: string): Promise<T> {
  const res = await get(context, path);
  expect(res.status, res.body).toBe(200);
  return parseStrictJson(res.body) as unknown as T;
}

/**
 * A route A reader of the memory ledger, as the publisher's participant
 * answers; with `readsArchived`, before any pruning (an archived declaration's
 * create and update are still readable).
 */
function memoryLedgerFetcher(ledger: MemoryLedger, readsArchived = false): DeclarationFetcher {
  type Declaration = MemoryLedger["declarations"][number];
  const onLedger = (d: Declaration): LedgerDeclaration => ({
    publisher: PARTY,
    observers: d.args.observers,
    feedId: d.args.feed_id,
    asOf: d.args.as_of,
    specVersion: d.args.spec_version,
    profiles: d.args.profiles,
    methodologyHash: d.args.methodology_sha256,
    mode: d.args.mode === "full" ? "Full" : "Root",
    merkleRoot: d.args.merkle_root,
    items: d.args.items,
    signingKeyId: d.args.signing_key_id,
    revision: d.args.revision,
    supersedes: d.args.supersedes,
    history: d.args.history,
  });
  return {
    readsArchived,
    async fetchDeclaration(contractId) {
      const d = ledger.declarations.find((x) => x.ref.contract_id === contractId);
      if (!d) return { status: "not_found" };
      const created = { update_id: d.ref.update_id, record_time: d.ref.record_time };
      if (d.active)
        return { status: "active", template_id: TEMPLATE_ID, declaration: onLedger(d), created };
      return readsArchived
        ? { status: "archived", template_id: TEMPLATE_ID, declaration: onLedger(d), created }
        : { status: "archived", template_id: TEMPLATE_ID };
    },
    async listActiveDeclarations({ feed_id }) {
      return ledger
        .active()
        .filter((d) => d.args.feed_id === feed_id)
        .map((d) => ({
          contract_id: d.ref.contract_id,
          template_id: TEMPLATE_ID,
          declaration: onLedger(d),
        }));
    },
  };
}

/** `reader` serving `edit(log)` as the feed's log. */
function withLog(
  reader: PublicFeedReader,
  edit: (log: PublishedLog) => PublishedLog | null,
): PublicFeedReader {
  return {
    itemsAfter: (...a) => reader.itemsAfter(...a),
    newestSnapshotStart: (...a) => reader.newestSnapshotStart(...a),
    latestPublication: (...a) => reader.latestPublication(...a),
    snapshotsOn: (...a) => reader.snapshotsOn(...a),
    keyFirstUse: (...a) => reader.keyFirstUse(...a),
    methodologyHashes: (...a) => reader.methodologyHashes(...a),
    async feedLog(feedId) {
      const log = await reader.feedLog(feedId);
      return log ? edit(structuredClone(log)) : null;
    },
  };
}

/** The same number of entries with the first one's root changed, and a head root to match. */
function rebuiltHistory(feedId: string, log: PublishedLog): PublishedLog {
  const first = log.entries[0];
  const head = log.entries.at(-1);
  if (!first || !head?.history) throw new Error("log has no head");
  first.merkleRoot = "11".repeat(32);
  head.history.root = logRoot(
    log.entries.map((e) => ({
      feedId,
      asOf: `${e.date}T23:59:59Z`,
      revision: e.revision,
      merkleRoot: e.merkleRoot,
    })),
  );
  return log;
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

function schemaProblems(kind: "discovery" | "archive" | "log", doc: unknown): string[] {
  return validateDocument(kind, doc).map((e) => `${e.path} ${e.message}`);
}

describe("the log route", () => {
  it("serves the head and every entry, rebuilding to the head's root, with a strong ETag", async () => {
    const feed = await historyFeed({ through: "2026-12-31", correct: "2026-12-29" });
    const res = await get(feed.context, `/${feed.feedId}/log`);
    expect(res.status, res.body).toBe(200);
    expect(res.headers.get("etag")).toBe(strongEtag(res.body));
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const log = parseStrictJson(res.body) as unknown as LogDocument;
    expect(schemaProblems("log", log)).toEqual([]);

    // Five days and a correction, each one entry in anchoring order.
    expect(log.entries.map((e) => `${e.as_of.slice(0, 10)} r${e.revision}`)).toEqual([
      "2026-12-27 r1",
      "2026-12-28 r1",
      "2026-12-29 r1",
      "2026-12-30 r1",
      "2026-12-31 r1",
      "2026-12-29 r2",
    ]);
    expect(log.head.history.size).toBe("6");
    expect(log.head.contract_id).toBe(log.entries.at(-1)?.contract_id);
    expect(log.head.created_event_blob).not.toBeNull();
    expect(log.head.template_id).toBe(TEMPLATE_ID);
    expect(log.head.observers).toEqual([]);
    expect(log.generated_at).toBe(log.head.record_time);
    // Root mode advances: only the head is still active, on the ledger as in the log.
    expect(log.entries.map((e) => e.active)).toEqual([false, false, false, false, false, true]);
    expect(feed.ledger.active().map((d) => d.ref.contract_id)).toEqual([log.head.contract_id]);
    const rebuilt = logRoot(
      log.entries.map((e) => ({
        feedId: log.feed_id,
        asOf: e.as_of,
        revision: e.revision,
        merkleRoot: e.merkle_root,
      })),
    );
    expect(rebuilt).toBe(log.head.history.root);

    const etag = res.headers.get("etag") ?? "";
    expect((await get(feed.context, `/${feed.feedId}/log`, { "if-none-match": etag })).status).toBe(
      304,
    );
    await publishNextDay(feed, "2027-01-01");
    const next = await get(feed.context, `/${feed.feedId}/log`, { "if-none-match": etag });
    expect(next.status).toBe(200);
    expect((parseStrictJson(next.body) as unknown as LogDocument).head.history.size).toBe("7");
  });

  it("pages the entries with next_start and refuses a page past the log", async () => {
    const feed = await historyFeed({ through: "2026-12-31", correct: "2026-12-29" });
    const whole = await getJson<LogDocument>(feed.context, `/${feed.feedId}/log`);
    expect(whole).not.toHaveProperty("next_start");
    const pages: LogDocument[] = [];
    for (let start: string | undefined = "0"; start !== undefined; ) {
      const page: LogDocument = await getJson<LogDocument>(
        feed.context,
        `/${feed.feedId}/log?start=${start}&limit=4`,
      );
      expect(schemaProblems("log", page)).toEqual([]);
      expect(page.head).toEqual(whole.head);
      pages.push(page);
      start = page.next_start;
    }
    expect(pages.map((p) => p.entries.length)).toEqual([4, 2]);
    expect(pages.flatMap((p) => p.entries)).toEqual(whole.entries);
    for (const [query, error] of [
      ["start=6", "invalid_start"],
      ["start=-1", "invalid_start"],
      ["limit=0", "invalid_limit"],
      ["limit=10001", "invalid_limit"],
    ]) {
      const res = await get(feed.context, `/${feed.feedId}/log?${query}`);
      expect(res.status, query).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error });
    }
  });

  it("serves a consistency proof from any earlier size to the head", async () => {
    const feed = await historyFeed({ through: "2026-12-31" });
    const log = await getJson<LogDocument>(feed.context, `/${feed.feedId}/log`);
    const rootAt = (m: number) =>
      logRoot(
        log.entries.slice(0, m).map((e) => ({
          feedId: log.feed_id,
          asOf: e.as_of,
          revision: e.revision,
          merkleRoot: e.merkle_root,
        })),
      );
    for (const m of [1, 3, 5]) {
      const doc = await getJson<LogConsistencyDocument>(
        feed.context,
        `/${feed.feedId}/log/consistency?from=${m}`,
      );
      expect(validateDocument("logConsistency", doc)).toEqual([]);
      expect(doc).toMatchObject({ from: String(m), to: "5", head_root: log.head.history.root });
      expect(verifyConsistency(m, 5, rootAt(m), doc.head_root, doc.proof)).toBe(true);
    }
    for (const query of ["from=0", "from=6", ""]) {
      const res = await get(feed.context, `/${feed.feedId}/log/consistency?${query}`);
      expect(res.status, query).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error: "invalid_from" });
    }
  });

  it("is read page by page by the validator and the consumer", async () => {
    const feed = await historyFeed({ through: "2026-12-31", correct: "2026-12-29" });
    const handler = fetchOver(() => feed.context);
    const requested: string[] = [];
    const fetch = (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/log")) {
        url.searchParams.set("limit", "4");
        requested.push(url.search);
      }
      return handler(url.toString(), init);
    };
    const http = {
      async get(url: string, headers?: Record<string, string>) {
        const res = await fetch(url, { headers: headers ?? {} });
        return {
          status: res.status,
          header: (n: string) => res.headers.get(n),
          body: await res.text(),
        };
      },
    };
    const report = await validateFeed({ baseUrl: BASE_URL, http, since: "start" });
    expect(report.findings.filter((f) => f.status === "fail")).toEqual([]);
    expect(requested).toContain("?start=4&limit=4");
    const discovery = await discover(BASE_URL, { fetch });
    const checked = await verifyLog(selectFeed(discovery), { discovery, fetch });
    expect(checked.problems).toEqual([]);
    expect(checked.log?.size).toBe(6);
  });

  it("ends at the newest published snapshot while a newer one is anchored but not published", async () => {
    const feed = await historyFeed({ through: "2026-12-29" });
    const archive = feed.ctx.adapters.archive;
    feed.ctx.adapters.archive = {
      put: async () => {
        throw new Error("archive down");
      },
    };
    feed.clock.advance(3600_000);
    await expect(
      runCorrection(feed.ctx, "2026-12-28", ["example.com/companies_onboarded_count"]),
    ).rejects.toThrow(/archive down/);
    feed.ctx.adapters.archive = archive;

    const log = await getJson<LogDocument>(feed.context, `/${feed.feedId}/log`);
    expect(log.entries.map((e) => `${e.as_of.slice(0, 10)} r${e.revision}`)).toEqual([
      "2026-12-27 r1",
      "2026-12-28 r1",
      "2026-12-29 r1",
    ]);
    expect(log.entries.at(-1)?.active).toBe(true);
    expect(log.head.created_event_blob).not.toBeNull();
    const served = await getJson<ArchiveDocument>(
      feed.context,
      `/${feed.feedId}/archive/2026-12-28`,
    );
    expect(served.snapshots.map((x) => x.revision)).toEqual(["1"]);
    expect(served.snapshots[0]?.log_proof?.head_size).toBe("3");
  });

  it("answers 404 for a feed that keeps every declaration active, or has no head yet", async () => {
    const feed = await historyFeed({ through: "2026-12-28" });
    const noHead: FeedServerContext = {
      ...feed.context,
      reader: withLog(feed.context.reader, () => null),
    };
    const keepActive: FeedServerContext = {
      ...noHead,
      config: { ...noHead.config, history: "keep-active" },
    };
    const refused = await get(keepActive, `/${feed.feedId}/log`);
    expect(refused.status).toBe(404);
    expect(JSON.parse(refused.body)).toMatchObject({
      error: "log_not_found",
      message: expect.stringMatching(/keeps every declaration active/),
    });
    const empty = await get(noHead, `/${feed.feedId}/log`);
    expect(empty.status).toBe(404);
    expect(JSON.parse(empty.body)).toMatchObject({
      error: "log_not_found",
      message: expect.stringMatching(/has no log head yet/),
    });
  });

  it("serves the log of a feed configured to keep every declaration active once it has one", async () => {
    const feed = await historyFeed({ through: "2026-12-28" });
    const keepActive: FeedServerContext = {
      ...feed.context,
      config: { ...feed.context.config, history: "keep-active" },
    };
    const served = await get(keepActive, `/${feed.feedId}/log`);
    expect(served.status).toBe(200);
    const archive = await getJson<ArchiveDocument>(
      keepActive,
      `/${feed.feedId}/archive/2026-12-28`,
    );
    expect(archive.snapshots[0]?.declaration).toHaveProperty("log_index");
  });

  it("answers 503 for a log that does not rebuild to its head's root", async () => {
    const feed = await historyFeed({ through: "2026-12-29" });
    const broken: FeedServerContext = {
      ...feed.context,
      reader: withLog(feed.context.reader, (log) => {
        const first = log.entries[0];
        if (first) first.merkleRoot = "22".repeat(32);
        return log;
      }),
    };
    for (const path of [`/${feed.feedId}/log`, `/${feed.feedId}/archive/2026-12-28`]) {
      const res = await get(broken, path);
      expect(res.status, path).toBe(503);
      expect(JSON.parse(res.body)).toMatchObject({ error: "log_unavailable" });
    }
  });

  it("serves a full-mode head's blob only when every item of its snapshot is public", async () => {
    const feed = await historyFeed({ mode: "full", through: "2026-12-28" });
    const served = await getJson<LogDocument>(feed.context, `/${feed.feedId}/log`);
    expect(served.head.mode).toBe("full");
    expect(served.head.created_event_blob).not.toBeNull();

    const reader = feed.context.reader;
    const restricted: FeedServerContext = {
      ...feed.context,
      reader: {
        ...withLog(reader, (log) => log),
        async snapshotsOn(feedId, date) {
          return (await reader.snapshotsOn(feedId, date)).map((s) => ({
            ...s,
            items: s.items.map((i, n) =>
              n === 0 ? { ...i, privacy: { ...i.privacy, visibility: "restricted" } } : i,
            ),
          }));
        },
      },
    };
    const log = await getJson<LogDocument>(restricted, `/${feed.feedId}/log`);
    expect(log.head.created_event_blob).toBeNull();
    const archive = await getJson<ArchiveDocument>(
      restricted,
      `/${feed.feedId}/archive/2026-12-28`,
    );
    expect(archive.snapshots[0]?.declaration.created_event_blob).toBeNull();
  });
});

describe("discovery and the archive of a feed with a log", () => {
  it("lists the log and the newest declaration release", async () => {
    const feed = await historyFeed({ through: "2026-12-28" });
    const d = await getJson<DiscoveryDocument>(feed.context, "/.well-known/canton-asset-feed.json");
    expect(schemaProblems("discovery", d)).toEqual([]);
    expect(d.feeds[0]).toMatchObject({
      history: "log",
      log_url: `${BASE_URL}/${feed.feedId}/log`,
    });
    expect(d.declaration_template.package_id).toBe(DECLARATION_PACKAGE_ID);

    // A feed never returns to keep active: a log head overrides the configuration.
    const configured = { ...feed.context.config, history: "keep-active" as const };
    const withLogHead = await getJson<DiscoveryDocument>(
      { ...feed.context, config: configured },
      "/.well-known/canton-asset-feed.json",
    );
    expect(withLogHead.feeds[0]).toMatchObject({
      history: "log",
      log_url: `${BASE_URL}/${feed.feedId}/log`,
    });

    const keepActive = await getJson<DiscoveryDocument>(
      {
        ...feed.context,
        config: configured,
        reader: withLog(feed.context.reader, () => null),
      },
      "/.well-known/canton-asset-feed.json",
    );
    expect(schemaProblems("discovery", keepActive)).toEqual([]);
    expect(keepActive.feeds[0]?.history).toBe("keep-active");
    expect(keepActive.feeds[0]).not.toHaveProperty("log_url");
  });

  it("serves each snapshot's position, history and proofs, the inclusion one against the current head", async () => {
    const feed = await historyFeed({ through: "2026-12-30", correct: "2026-12-28" });
    const path = `/${feed.feedId}/archive/2026-12-28`;
    const first = await get(feed.context, path);
    const archive = parseStrictJson(first.body) as unknown as ArchiveDocument;
    expect(schemaProblems("archive", archive)).toEqual([]);
    const log = await getJson<LogDocument>(feed.context, `/${feed.feedId}/log`);
    const entryRoot = (size: number) =>
      logRoot(
        log.entries.slice(0, size).map((e) => ({
          feedId: log.feed_id,
          asOf: e.as_of,
          revision: e.revision,
          merkleRoot: e.merkle_root,
        })),
      );

    expect(archive.snapshots.map((s) => s.declaration.log_index)).toEqual(["1", "4"]);
    for (const s of archive.snapshots) {
      const index = Number(s.declaration.log_index);
      const history = s.declaration.history;
      if (!history || !s.log_proof) throw new Error("snapshot without log members");
      expect(history.size).toBe(String(index + 1));
      expect(history.root).toBe(entryRoot(index + 1));
      expect(s.log_proof).toMatchObject({
        head_size: log.head.history.size,
        head_root: log.head.history.root,
      });
      const entry = {
        feedId: archive.feed_id,
        asOf: s.as_of,
        revision: s.revision,
        merkleRoot: s.declaration.merkle_root,
      };
      expect(
        verifyLogInclusion({
          entry,
          logIndex: index,
          logSize: Number(s.log_proof.head_size),
          path: s.log_proof.inclusion_path,
          root: s.log_proof.head_root,
        }),
      ).toBe(true);
      expect(
        verifyConsistency(
          index,
          index + 1,
          entryRoot(index),
          history.root,
          s.consistency_proof ?? [],
        ),
      ).toBe(true);
    }

    // A new head changes the inclusion proof, so the archive's ETag, while its snapshots stay.
    await publishNextDay(feed, "2026-12-31");
    const later = await get(feed.context, path, {
      "if-none-match": first.headers.get("etag") ?? "",
    });
    expect(later.status).toBe(200);
    const moved = parseStrictJson(later.body) as unknown as ArchiveDocument;
    expect(moved.snapshots.map((s) => s.declaration)).toEqual(
      archive.snapshots.map((s) => s.declaration),
    );
    expect(moved.snapshots[0]?.log_proof?.head_size).toBe("6");
  });

  it("serves a keep-active feed's archive without log members", async () => {
    const feed = await historyFeed({ keepActiveThrough: "2026-12-28", through: "2026-12-28" });
    const keepActive: FeedServerContext = {
      ...feed.context,
      config: { ...feed.context.config, history: "keep-active" },
    };
    const archive = await getJson<ArchiveDocument>(
      keepActive,
      `/${feed.feedId}/archive/2026-12-28`,
    );
    expect(schemaProblems("archive", archive)).toEqual([]);
    const s = archive.snapshots[0];
    expect(s?.declaration).not.toHaveProperty("log_index");
    expect(s).not.toHaveProperty("log_proof");
  });
});

describe("a feed moved to a log, end to end", () => {
  it("passes the validator and the consumer, and fails a rebuilt history", async () => {
    const feed = await historyFeed({
      keepActiveThrough: "2026-12-29",
      through: "2027-01-01",
      correct: "2026-12-31",
    });
    let context = feed.context;
    const fetch = fetchOver(() => context);
    const ledger = memoryLedgerFetcher(feed.ledger);

    const log = await getJson<LogDocument>(context, `/${feed.feedId}/log`);
    // Three declarations from before the log, then three days and a correction in it.
    expect(log.head.history.size).toBe("7");
    const unlogged = await getJson<ArchiveDocument>(context, `/${feed.feedId}/archive/2026-12-28`);
    expect(schemaProblems("archive", unlogged)).toEqual([]);
    expect(unlogged.snapshots[0]?.declaration.history).toBeNull();
    expect(unlogged.snapshots[0]?.consistency_proof).toBeNull();
    // The unlogged declarations are archived: the head's log commits to them.
    expect(feed.ledger.active().map((d) => d.ref.contract_id)).toEqual([log.head.contract_id]);

    const http = {
      async get(url: string, headers?: Record<string, string>) {
        const res = await fetch(url, { headers: headers ?? {} });
        return {
          status: res.status,
          header: (n: string) => res.headers.get(n),
          body: await res.text(),
        };
      },
    };
    const first = await validateFeed({ baseUrl: BASE_URL, http, since: "start", ledger });
    expect(first.ok, JSON.stringify(first.findings.filter((f) => f.status === "fail"))).toBe(true);
    expect(first.heads).toEqual([
      expect.objectContaining({ size: "7", root: log.head.history.root }),
    ]);

    const consumer = followFeed(BASE_URL, { fetch, ledger });
    const synced = await consumer.sync();
    expect(synced.items.length).toBeGreaterThan(0);
    expect(synced.items.every((i) => i.ok)).toBe(true);
    expect(synced.log?.ok).toBe(true);

    // The publisher rewrites its history: the same size, another first entry, a matching root.
    context = {
      ...feed.context,
      reader: withLog(feed.context.reader, (l) => rebuiltHistory(feed.feedId, l)),
    };
    const second = await validateFeed({
      baseUrl: BASE_URL,
      http,
      since: "start",
      recordedHeads: first.heads,
    });
    expect(second.ok).toBe(false);
    expect(second.findings.some((f) => f.check === "log" && f.status === "fail")).toBe(true);
    expect(second.heads).toEqual(first.heads);

    // The consumer reads the log again with the next day's items, and holds the heads it saw.
    await publishNextDay(feed, "2027-01-02");
    const resynced = await consumer.sync();
    expect(resynced.log?.ok).toBe(false);
    expect(resynced.items.length).toBeGreaterThan(0);
    expect(resynced.items.some((i) => i.ok)).toBe(false);
  });
});

describe("the consumer's head of a feed with a log", () => {
  it("records no head and verifies no item when one date's snapshot fails", async () => {
    const feed = await historyFeed({ through: "2026-12-28" });
    const handler = fetchOver(() => feed.context);
    const clean = await discover(BASE_URL, { fetch: handler });
    const recorded = await syncFeed({
      discovery: clean,
      feed: selectFeed(clean),
      store: new ItemStore(),
      state: null,
      fetch: handler,
    });
    expect(recorded.items.every((i) => i.ok)).toBe(true);
    expect(recorded.heads).toHaveLength(1);

    await publishNextDay(feed, "2026-12-29");
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const res = await handler(input, init);
      if (!String(input).endsWith("/archive/2026-12-28")) return res;
      const doc = JSON.parse(await res.text()) as ArchiveDocument;
      for (const x of doc.snapshots)
        x.log_proof = { ...must(x.log_proof), head_root: "33".repeat(32) };
      return Response.json(doc);
    };
    const discovery = await discover(BASE_URL, { fetch });
    const result = await syncFeed({
      discovery,
      feed: selectFeed(discovery),
      store: new ItemStore(),
      state: null,
      fetch,
      heads: recorded.heads,
    });
    expect(result.log?.ok).toBe(true);
    const other = result.items.filter((i) => i.verification.item?.as_of.startsWith("2026-12-29"));
    expect(other.length).toBeGreaterThan(0);
    for (const i of other) {
      expect(i.verification.ok).toBe(true);
      expect(i.status).toBe("pending");
      expect(i.problems).toContainEqual(
        expect.stringMatching(/^archive: log: head not recorded: snapshot 2026-12-28 r1 failed/),
      );
    }
    expect(result.items.some((i) => i.ok)).toBe(false);
    expect(result.heads).toEqual(recorded.heads);
  });
});

describe("the validator's ledger check of a feed with a log", () => {
  async function validated(feed: HistoryFeed, ledger: DeclarationFetcher, context = feed.context) {
    const fetch = fetchOver(() => context);
    const http = {
      async get(url: string, headers?: Record<string, string>) {
        const res = await fetch(url, { headers: headers ?? {} });
        return {
          status: res.status,
          header: (n: string) => res.headers.get(n),
          body: await res.text(),
        };
      },
    };
    return validateFeed({ baseUrl: BASE_URL, http, since: "start", ledger });
  }
  const fails = (report: Awaited<ReturnType<typeof validateFeed>>) =>
    report.findings.filter((f) => f.status === "fail").map((f) => `${f.check} ${f.message}`);

  it("checks every archived declaration's create while the participant holds it", async () => {
    const feed = await historyFeed({ through: "2026-12-30", correct: "2026-12-28" });
    const report = await validated(feed, memoryLedgerFetcher(feed.ledger, true));
    expect(fails(report)).toEqual([]);
    expect(report.heads).toHaveLength(1);
  });

  it("fails an advance onto a rebuilt log that the archived previous head contradicts", async () => {
    const feed = await historyFeed({ through: "2026-12-30" });
    // The publisher advanced onto a log whose first entry it changed: the served log and the
    // new head agree, but the archived heads still hold the roots of the genuine log.
    const rebuilt = withLog(feed.context.reader, (l) => rebuiltHistory(feed.feedId, l));
    const served = must(await rebuilt.feedLog(feed.feedId));
    const head = must(feed.ledger.active()[0]);
    const history = must(head.args.history);
    history.root = must(served.entries.at(-1)?.history).root;
    const report = await validated(feed, memoryLedgerFetcher(feed.ledger, true), {
      ...feed.context,
      reader: rebuilt,
    });
    expect(fails(report)).toContainEqual(
      expect.stringMatching(
        /^ledger its history \(log size 3, root [0-9a-f]+\) is not a prefix of the head's log/,
      ),
    );
  });

  it("confirms the head that arrived while the run read the archives", async () => {
    const feed = await historyFeed({ through: "2026-12-29" });
    const ledger = memoryLedgerFetcher(feed.ledger);
    let advanced = false;
    const racing: DeclarationFetcher = {
      ...ledger,
      async fetchDeclaration(cid, context) {
        if (!advanced) {
          advanced = true;
          await publishNextDay(feed, "2026-12-30");
        }
        return ledger.fetchDeclaration(cid, context);
      },
    };
    const report = await validated(feed, racing);
    expect(fails(report)).toEqual([]);
    expect(report.heads).toEqual([expect.objectContaining({ size: "4" })]);
  });

  it("records no head the ledger refused", async () => {
    const feed = await historyFeed({ through: "2026-12-29" });
    const ledger = memoryLedgerFetcher(feed.ledger);
    const refusing: DeclarationFetcher = {
      ...ledger,
      fetchDeclaration: async () => ({ status: "not_found" }),
    };
    const report = await validated(feed, refusing);
    expect(fails(report)).toContainEqual(
      expect.stringMatching(/^ledger the head is not on the ledger/),
    );
    expect(report.heads).toEqual([]);
  });

  it("fails a log head whose record time is not its create's", async () => {
    const feed = await historyFeed({ through: "2026-12-29" });
    const backdated = withLog(feed.context.reader, (l) => {
      l.head.recordTime = "2026-12-01T00:00:00Z";
      return l;
    });
    const report = await validated(feed, memoryLedgerFetcher(feed.ledger), {
      ...feed.context,
      reader: backdated,
    });
    expect(fails(report)).toContainEqual(
      expect.stringMatching(/^ledger record time .* is not the served 2026-12-01T00:00:00Z/),
    );
  });
});

describe("a null consistency_proof", () => {
  it("fails in the consumer when the previous snapshot, on an earlier date, has a history", async () => {
    const feed = await historyFeed({ through: "2026-12-29" });
    const handler = fetchOver(() => feed.context);
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const res = await handler(input, init);
      if (!String(input).endsWith("/archive/2026-12-29")) return res;
      const doc = JSON.parse(await res.text()) as ArchiveDocument;
      for (const x of doc.snapshots) x.consistency_proof = null;
      return Response.json(doc);
    };
    const discovery = await discover(BASE_URL, { fetch });
    const f = selectFeed(discovery);
    const { log } = await verifyLog(f, { discovery, fetch });
    const checked = await verifyArchive(f, "2026-12-29", { discovery, log, fetch });
    expect(checked.snapshots[0]?.problems).toContainEqual(
      "log: consistency_proof is null, yet the previous declaration has a history",
    );
  });
});
