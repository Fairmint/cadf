import { beforeAll, describe, expect, it } from "vitest";
import { canonicalize, parseStrictJson } from "../../src/core/canonical-json.js";
import type { FeedDocument } from "../../src/core/types.js";
import { methodologyHash } from "../../src/publisher/index.js";
import {
  CursorError,
  decodeCursor,
  encodeCursor,
  FeedHttpError,
  type FeedServerContext,
  feedPage as feedPageHandler,
  MAX_PAGE_SIZE,
  START_CURSOR,
} from "../../src/server/index.js";
import { validateDocument, validateFeed } from "../../src/validate/index.js";
import {
  BASE_PATH,
  BASE_URL,
  FEED_PATH,
  type FeedFixture,
  httpClient,
  ORIGIN,
  publishedFeed,
  request,
  THROUGH,
} from "./fixture.js";

let fx: FeedFixture;
let context: FeedServerContext;

async function get(path: string, headers: Record<string, string> = {}) {
  return request(context, `${ORIGIN}${path}`, headers);
}

async function feedPage(query = ""): Promise<FeedDocument> {
  const res = await get(`${FEED_PATH}/feed.json${query}`);
  expect(res.status, res.body).toBe(200);
  return parseStrictJson(res.body) as unknown as FeedDocument;
}

async function walk(limit: number): Promise<FeedDocument[]> {
  const pages: FeedDocument[] = [];
  let cursor = START_CURSOR;
  for (let i = 0; i < 1000; i++) {
    const page = await feedPage(`?since=${cursor}&limit=${limit}`);
    pages.push(page);
    if (page.items.length === 0) break;
    cursor = page.next;
  }
  return pages;
}

async function withContext<T>(c: FeedServerContext, run: () => Promise<T>): Promise<T> {
  const saved = context;
  context = c;
  try {
    return await run();
  } finally {
    context = saved;
  }
}

beforeAll(async () => {
  fx = await publishedFeed();
  context = fx.context;
});

describe("cadf validate against the server", () => {
  it("passes with no failure, walking the whole history from start", async () => {
    const report = await validateFeed({
      baseUrl: BASE_URL,
      http: httpClient(() => context),
      since: START_CURSOR,
    });
    const failures = report.findings.filter((f) => f.status === "fail");
    expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
    expect(report.stats.items).toBeGreaterThan(0);
    expect(report.stats.archives).toBeGreaterThan(0);
  });
});

describe("documents", () => {
  it("serve schema-valid canonical JSON with no JSON number", async () => {
    const discovery = await get(`${BASE_PATH}/.well-known/canton-asset-feed.json`);
    const d = parseStrictJson(discovery.body);
    expect(validateDocument("discovery", d)).toEqual([]);
    expect(discovery.body).toBe(canonicalize(d));
    expect(discovery.headers.get("content-type")).toMatch(/^application\/json/);

    const page = await get(`${FEED_PATH}/feed.json`);
    expect(validateDocument("feed", parseStrictJson(page.body))).toEqual([]);

    const archive = await get(`${FEED_PATH}/archive/2026-12-31T00:00:00Z`);
    const a = parseStrictJson(archive.body) as unknown as { snapshots: { revision: string }[] };
    expect(validateDocument("archive", a as never)).toEqual([]);
    expect(a.snapshots.map((s) => s.revision)).toEqual(["1", "2"]);
  });

  it("serve the methodology byte for byte as hashed", async () => {
    const res = await get(`${BASE_PATH}/methodology/${fx.methodology.name}`);
    expect(res.status).toBe(200);
    expect(res.body).toBe(canonicalize(fx.methodology));
    const item = (await feedPage()).items[0];
    expect(item?.evidence.methodology_sha256).toBe(methodologyHash(fx.methodology));
    expect(item?.evidence.methodology).toBe(`${BASE_URL}/methodology/${fx.methodology.name}`);
  });

  it("serve an archived methodology version only when a published snapshot hashed it", async () => {
    const derived = { ...fx.methodology, name: "example-equity-0.1.freeze-000000000000" };
    fx.archive.objects.set(`${derived.feed_id}/methodology/${derived.name}.json`, {
      body: new TextEncoder().encode(canonicalize(derived)),
      contentType: "application/json",
      versionId: "v",
    });
    expect((await get(`${BASE_PATH}/methodology/${derived.name}`)).status).toBe(404);
    expect((await get(`${BASE_PATH}/methodology/unknown-v9`)).status).toBe(404);
    // The version the publisher archived (the one its snapshots hashed) is served from the archive.
    const archived = await withContext(
      {
        ...context,
        bundled: { ...context.bundled, name: "another-current-version" },
      },
      () => get(`${BASE_PATH}/methodology/${fx.methodology.name}`),
    );
    expect(archived.status).toBe(200);
    expect(archived.body).toBe(canonicalize(fx.methodology));
  });

  it("serve every signing key and 404 an unknown one", async () => {
    const ok = await get(`${BASE_PATH}/keys/${fx.keyId}`);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ key_id: fx.keyId, status: "active" });
    expect(fx.keyId).toMatch(/^example-equity-ed25519-[0-9a-f]{16}$/);
    expect((await get(`${BASE_PATH}/keys/nope`)).status).toBe(404);
  });

  it("date an active key that has signed nothing from the feed start", async () => {
    const res = await withContext(
      {
        ...context,
        activeKey: async () => ({
          keyId: "example-equity-ed25519-unused",
          alg: "ed25519" as const,
          publicKey: `${"A".repeat(43)}=`,
        }),
      },
      () => get(`${BASE_PATH}/keys/example-equity-ed25519-unused`),
    );
    expect(JSON.parse(res.body)).toMatchObject({ valid_from: "2026-12-28T00:00:00Z" });
  });

  it("404 an as_of with no snapshot and 400 a malformed one", async () => {
    expect((await get(`${FEED_PATH}/archive/2026-01-02T00:00:00Z`)).status).toBe(404);
    expect((await get(`${FEED_PATH}/archive/yesterday`)).status).toBe(400);
    expect((await get(`${FEED_PATH}/archive/2026-99-99`)).status).toBe(400);
    expect((await get(`${FEED_PATH}/archive/2026-02-30`)).status).toBe(400);
  });

  it("render the same items as Atom 1.0", async () => {
    const res = await get(`${FEED_PATH}/feed.atom`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/atom\+xml/);
    const ids = [...res.body.matchAll(/<entry>\s*<id>([^<]*)<\/id>/g)].map((m) => m[1]);
    expect(ids).toEqual((await feedPage()).items.map((i) => i.item_id));
    expect(res.body).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
  });
});

describe("ETag and 304", () => {
  const paths = [
    "/.well-known/canton-asset-feed.json",
    "/example-equity/feed.json",
    `/example-equity/feed.json?since=${START_CURSOR}&limit=2`,
    "/example-equity/feed.atom",
    "/example-equity/archive/2027-01-01T00:00:00Z",
    "/methodology/example-equity-0.1",
    "/keys/<active key>",
  ];

  it.each(paths)("%s answers 304 with no body on a matching If-None-Match", async (p) => {
    const path = p.replace("<active key>", fx.keyId);
    const first = await get(`${BASE_PATH}${path}`);
    expect(first.status, first.body).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    const again = await get(`${BASE_PATH}${path}`);
    expect(again.headers.get("etag")).toBe(etag);
    const cached = await get(`${BASE_PATH}${path}`, { "if-none-match": etag ?? "" });
    expect(cached.status).toBe(304);
    expect(cached.body).toBe("");
    expect(cached.headers.get("etag")).toBe(etag);
    const weak = await get(`${BASE_PATH}${path}`, { "if-none-match": `"x", W/${etag}` });
    expect(weak.status).toBe(304);
    const any = await get(`${BASE_PATH}${path}`, { "if-none-match": "*" });
    expect(any.status).toBe(304);
    const stale = await get(`${BASE_PATH}${path}`, { "if-none-match": '"other"' });
    expect(stale.status).toBe(200);
    expect(stale.body).toBe(first.body);
  });
});

/** The `as_of` in an item id. */
const asOfOf = (id: string) => /:(\d{4}-[^:]+:\d\d:\d\dZ)/.exec(id)?.[1] ?? "";

describe("paging", () => {
  it("walks every published item once, in publication order, from start", async () => {
    const pages = await walk(3);
    const ids = pages.flatMap((p) => p.items.map((i) => i.item_id));
    expect(new Set(ids).size).toBe(ids.length);
    const whole = (await feedPage(`?since=${START_CURSOR}`)).items.map((i) => i.item_id);
    expect(ids).toEqual(whole);
    // Snapshot dates never go backwards except for the correction, published last.
    const asOfs = ids.map(asOfOf);
    expect(asOfs.slice(0, -1)).toEqual([...asOfs.slice(0, -1)].sort());
    expect(ids.at(-1)).toMatch(/:2026-12-31T00:00:00Z:r2$/);
    // Every page but the last two says has_more; the last item page does not, the empty one repeats its cursor.
    const last = pages.at(-1);
    const beforeLast = pages.at(-2);
    expect(last?.items).toEqual([]);
    expect(last?.has_more).toBe(false);
    expect(beforeLast?.has_more).toBe(false);
    expect(last?.next).toBe(beforeLast?.next);
    for (const p of pages.slice(0, -2)) expect(p.has_more).toBe(true);
  });

  it("lists the correction's supersession on the page that serves it", async () => {
    const pages = await walk(500);
    const sup = pages.flatMap((p) => p.supersessions);
    expect(sup).toHaveLength(1);
    expect(sup[0]?.item_id).toMatch(/example\.com\/issuers_count:all:2026-12-31T00:00:00Z$/);
    expect(sup[0]?.replaced_by).toBe(`${sup[0]?.item_id}:r2`);
  });

  it("serves the newest snapshot and the correction after it, and nothing after its cursor", async () => {
    const newest = await feedPage();
    const asOfs = new Set(newest.items.map((i) => asOfOf(i.item_id)));
    expect(asOfs.has(THROUGH)).toBe(true);
    expect(asOfs.has("2026-12-31T00:00:00Z")).toBe(true);
    expect(newest.has_more).toBe(false);
    const after = await feedPage(`?since=${newest.next}`);
    expect(after.items).toEqual([]);
    expect(after.next).toBe(newest.next);
  });

  it("caps limit at the configured page size", async () => {
    const capped = await withContext(
      { ...context, config: { ...context.config, pageSize: 2 } },
      () => feedPage(`?since=${START_CURSOR}&limit=50`),
    );
    expect(capped.items).toHaveLength(2);
    expect(capped.has_more).toBe(true);
  });

  it("refuses a limit outside 1 to MAX_PAGE_SIZE in the handler itself", async () => {
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_PAGE_SIZE + 1]) {
      for (const since of [undefined, START_CURSOR]) {
        const call = feedPageHandler(context, { since, limit });
        await expect(call, String(limit)).rejects.toBeInstanceOf(FeedHttpError);
        await expect(call, String(limit)).rejects.toMatchObject({
          status: 400,
          code: "invalid_limit",
        });
      }
    }
    expect(await feedPageHandler(context, { since: START_CURSOR, limit: 2 })).toEqual(
      await feedPage(`?since=${START_CURSOR}&limit=2`),
    );
    expect(
      (await feedPageHandler(context, { since: START_CURSOR, limit: MAX_PAGE_SIZE })).items.length,
    ).toBeGreaterThan(0);
  });

  it("refuses a cursor it did not issue", async () => {
    expect((await get(`${FEED_PATH}/feed.json?since=bogus`)).status).toBe(400);
    expect((await get(`${FEED_PATH}/feed.json?since=a%20b`)).status).toBe(400);
    const forged = Buffer.from("v1|2027-01-01T00:00:00Z|2026-12-31T00:00:00Z|1|007").toString(
      "base64url",
    );
    const res = await get(`${FEED_PATH}/feed.json?since=${forged}`);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: "invalid_cursor" });
  });

  it("round-trips cursors", () => {
    const pos = {
      publishedAt: "2027-01-03T00:31:00Z",
      asOf: "2026-12-31T00:00:00Z",
      revision: 2,
      leafIndex: 4,
    };
    expect(decodeCursor(encodeCursor(pos))).toEqual(pos);
    expect(decodeCursor(START_CURSOR)).toBeNull();
    expect(encodeCursor(pos)).toMatch(/^[A-Za-z0-9_-]{1,512}$/);
  });

  it("refuses cursors naming an impossible date or time", () => {
    const bad = (body: string) => Buffer.from(body, "utf8").toString("base64url");
    expect(() => decodeCursor(bad("v1|2026-12-01T00:00:00Z|2026-99-99|1|0"))).toThrow(CursorError);
    expect(() => decodeCursor(bad("v1|2026-12-01T00:00:00Z|2026-02-30|1|0"))).toThrow(CursorError);
    expect(() => decodeCursor(bad("v1|2026-12-01T24:00:00Z|2026-12-02T00:00:00Z|1|0"))).toThrow(
      CursorError,
    );
    expect(() => decodeCursor(bad("v1|2026-13-01T00:00:00Z|2026-12-02T00:00:00Z|1|0"))).toThrow(
      CursorError,
    );
  });

  it("holds back snapshots published within the settle window", async () => {
    const page = await withContext(
      { ...context, now: () => new Date("2027-01-03T00:31:30Z") },
      () => feedPage(),
    );
    expect(page.items).toEqual([]);
    expect(page.next).toBe(START_CURSOR);
    expect(page.generated_at).toBe("1970-01-01T00:00:00Z");
  });
});

describe("configuration", () => {
  it("answers 503 when the publisher party is not configured", async () => {
    await withContext(
      {
        ...context,
        config: { ...context.config, publisher: { ...context.config.publisher, partyId: null } },
      },
      async () => {
        const res = await get(`${FEED_PATH}/feed.json`);
        expect(res.status).toBe(503);
        expect(JSON.parse(res.body)).toMatchObject({ error: "publisher_not_configured" });
        expect((await get(`${BASE_PATH}/methodology/${fx.methodology.name}`)).status).toBe(200);
      },
    );
  });

  it("answers 503 when no signing key is known", async () => {
    await withContext({ ...context, activeKey: async () => null }, async () => {
      const res = await get(`${BASE_PATH}/.well-known/canton-asset-feed.json`);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body)).toMatchObject({ error: "no_signing_key" });
    });
  });
});
