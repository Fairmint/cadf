/**
 * One base URL serving two feeds (SPEC.md 9): discovery lists both, the
 * methodology and key routes answer for both, each feed's pages and archive
 * are under its own `/<feed_id>/`, and an unknown feed id is a 404.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { sha256Hex, utf8 } from "../../src/core/bytes.js";
import { canonicalize, parseStrictJson } from "../../src/core/canonical-json.js";
import type { ArchiveDocument, DiscoveryDocument, FeedDocument } from "../../src/core/types.js";
import {
  activeKeyFor,
  type FeedHost,
  type FeedServerContext,
  feedContext,
  hostFeeds,
} from "../../src/server/index.js";
import { formatReport, validateFeed } from "../../src/validate/index.js";
import {
  BASE_PATH,
  BASE_URL,
  type FeedFixture,
  httpClient,
  ORIGIN,
  publishedFeed,
  request,
} from "./fixture.js";

const SECOND = "example-equity-b";

let a: FeedFixture;
let b: FeedFixture;
let host: FeedHost;

beforeAll(async () => {
  [a, b] = await Promise.all([publishedFeed(), publishedFeed(SECOND)]);
  host = { feeds: [a.context, b.context] };
});

async function getJson<T>(path: string, on: FeedHost | FeedServerContext = host): Promise<T> {
  const res = await request(on, `${ORIGIN}${BASE_PATH}${path}`);
  expect(res.status, `${path}: ${res.body}`).toBe(200);
  return parseStrictJson(res.body) as unknown as T;
}

async function status(path: string, on: FeedHost | FeedServerContext = host) {
  const res = await request(on, `${ORIGIN}${BASE_PATH}${path}`);
  return { status: res.status, body: res.body };
}

describe("two feeds under one base URL", () => {
  it("discovery lists both feeds with their feed-scoped URLs and every key", async () => {
    const d = await getJson<DiscoveryDocument>("/.well-known/canton-asset-feed.json");
    expect(d.feeds.map((f) => f.feed_id)).toEqual(["example-equity", SECOND]);
    for (const f of d.feeds) {
      expect(f.feed_url).toBe(`${BASE_URL}/${f.feed_id}/feed.json`);
      expect(f.atom_url).toBe(`${BASE_URL}/${f.feed_id}/feed.atom`);
      expect(f.archive_url_template).toBe(`${BASE_URL}/${f.feed_id}/archive/{date}`);
      expect(f.methodology_url).toBe(`${BASE_URL}/methodology/${f.feed_id}-0.1`);
    }
    expect(d.signing_keys.map((k) => k.key_id).sort()).toEqual([a.keyId, b.keyId].sort());
  });

  it("serves each feed's pages and archive under its own path, and only its items", async () => {
    for (const [fx, id] of [
      [a, "example-equity"],
      [b, SECOND],
    ] as const) {
      const page = await getJson<FeedDocument>(`/${id}/feed.json?since=start`);
      expect(page.feed_id).toBe(id);
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.every((i) => i.feed_id === id)).toBe(true);
      expect(page.publisher.signing_key_id).toBe(fx.keyId);
      const archive = await getJson<ArchiveDocument>(`/${id}/archive/2026-12-30`);
      expect(archive.feed_id).toBe(id);
      const atom = await status(`/${id}/feed.atom`);
      expect(atom.status).toBe(200);
      expect(atom.body).toContain(`href="${BASE_URL}/${id}/feed.atom"`);
    }
  });

  it("serves both methodologies and both keys at the base URL", async () => {
    for (const fx of [a, b]) {
      expect((await status(`/methodology/${fx.methodology.name}`)).status).toBe(200);
      expect((await status(`/keys/${fx.keyId}`)).status).toBe(200);
    }
  });

  it("answers 404 for a feed it does not serve, on every feed-scoped route", async () => {
    for (const path of ["/other/feed.json", "/other/feed.atom", "/other/archive/2026-12-30"]) {
      const res = await status(path);
      expect(res.status, path).toBe(404);
      expect(res.body).toContain("feed_not_found");
    }
    expect(() => feedContext(host, "other")).toThrow(/no feed other/);
    // The feed-scoped routes no longer exist at the base URL.
    expect((await status("/feed.json")).status).toBe(404);
  });

  it("a single context is a host of one feed", async () => {
    const d = await getJson<DiscoveryDocument>("/.well-known/canton-asset-feed.json", a.context);
    expect(d.feeds.map((f) => f.feed_id)).toEqual(["example-equity"]);
    expect((await status(`/${SECOND}/feed.json`, a.context)).status).toBe(404);
  });

  it("passes the validator for both feeds", async () => {
    const r = await validateFeed({
      baseUrl: BASE_URL,
      since: "start",
      http: httpClient(() => host),
    });
    if (!r.ok) throw new Error(formatReport(r));
    expect(r.findings.filter((f) => f.status === "warn")).toEqual([]);
    expect(r.counts["item.signature"].fail).toBe(0);
    const ids = new Set(
      [
        ...(await getJson<FeedDocument>("/example-equity/feed.json?since=start&limit=1000")).items,
        ...(await getJson<FeedDocument>(`/${SECOND}/feed.json?since=start&limit=1000`)).items,
      ].map((i) => i.item_id),
    );
    expect(r.stats.items).toBe(ids.size);
  });
});

describe("a feed whose reader fails", () => {
  /** `b`, whose reader answers until it is `down` or `slow`. */
  function breakable() {
    const state = { down: false, slow: false };
    const { reader } = b.context;
    const orDown = async <T>(answer: () => Promise<T>) => {
      if (state.down) throw new Error("no database");
      if (state.slow) await new Promise((done) => setTimeout(done, 2_300));
      return answer();
    };
    const guarded = Object.assign(Object.create(reader) as typeof reader, {
      keyFirstUse: (id: string) => orDown(() => reader.keyFirstUse(id)),
      latestPublication: (id: string, at: string) => orDown(() => reader.latestPublication(id, at)),
    });
    return { state, context: { ...b.context, reader: guarded } };
  }
  const DISCOVERY = "/.well-known/canton-asset-feed.json";

  it("stays in discovery as it was last, with its key", async () => {
    const { state, context } = breakable();
    const both: FeedHost = { feeds: [a.context, context] };
    const before = await status(DISCOVERY, both);
    state.down = true;
    expect(await status(DISCOVERY, both)).toEqual(before);
    for (const { keyId } of [a, b])
      expect((await status(`/keys/${keyId}`, both)).status, keyId).toBe(200);
  });

  it.each(["down", "slow"] as const)("%s, is listed with the key it has now", async (how) => {
    const { state, context } = breakable();
    let active = await context.activeKey();
    const repeated: unknown[] = [];
    const rotated = {
      ...context,
      activeKey: async () => active,
      onRepeated: (error: unknown) => void repeated.push(error),
    };
    const both: FeedHost = { feeds: [a.context, rotated] };
    expect((await status(DISCOVERY, both)).status).toBe(200);
    expect(repeated).toEqual([]);
    const next = activeKeyFor(SECOND, new Uint8Array(32).fill(9));
    active = next;
    state[how] = true;
    const res = await status(DISCOVERY, both);
    expect(res.status).toBe(200);
    expect(res.body).toContain(next.keyId);
    // Each of the two things it reads.
    expect(repeated.map((e) => (e as Error).name)).toEqual(
      Array(2).fill(how === "down" ? "Error" : "StorageTimeoutError"),
    );
    expect((await status(`/keys/${next.keyId}`, both)).status).toBe(200);
  });

  it("is never left out: with nothing to fall back on, or alone, the request fails", async () => {
    const { state, context } = breakable();
    state.down = true;
    await expect(status(DISCOVERY, { feeds: [a.context, context] })).rejects.toThrow("no database");
    state.down = false;
    expect((await status(DISCOVERY, context)).status).toBe(200);
    state.down = true;
    await expect(status(DISCOVERY, context)).rejects.toThrow("no database");
  });
});

describe("methodology names across feeds", () => {
  it("refuses two feeds that bundle one name with different text, and accepts identical text", async () => {
    const clash: FeedHost = {
      feeds: [
        a.context,
        { ...b.context, bundled: { ...b.context.bundled, name: a.context.bundled.name } },
      ],
    };
    const res = await status(`/methodology/${a.methodology.name}`, clash);
    expect(res.status).toBe(503);
    expect(res.body).toContain("host_misconfigured");
    expect(() => hostFeeds(clash)).toThrow(/different text/);
    const same: FeedHost = {
      feeds: [
        a.context,
        { ...b.context, bundled: { ...b.context.bundled, ...a.context.bundled, feedId: SECOND } },
      ],
    };
    expect(hostFeeds(same)).toHaveLength(2);
  });

  it("refuses a name another feed serves from its archive with different text, and accepts identical text", async () => {
    const name = a.context.bundled.name;
    const archivedAs = (text: string): FeedHost => {
      const hash = sha256Hex(utf8(text));
      const reader = Object.assign(Object.create(b.context.reader) as typeof b.context.reader, {
        methodologyHashes: async () => new Set([hash]),
      });
      return {
        feeds: [
          a.context,
          {
            ...b.context,
            reader,
            archive: {
              get: async (key: string) =>
                key === `${SECOND}/methodology/${name}.json` ? text : null,
            },
          },
        ],
      };
    };
    const other = canonicalize({ ...a.methodology, feed_id: SECOND, version: "9.9" });
    const clash = await status(`/methodology/${name}`, archivedAs(other));
    expect(clash.status).toBe(503);
    expect(clash.body).toContain("host_misconfigured");
    const same = await status(`/methodology/${name}`, archivedAs(a.context.bundled.text));
    expect(same.status).toBe(200);
    expect(same.body).toBe(a.context.bundled.text);
  });
});

describe("a host's feeds must agree", () => {
  const variant = (change: Partial<FeedServerContext["config"]>): FeedHost => ({
    feeds: [a.context, { ...b.context, config: { ...b.context.config, ...change } }],
  });

  it("refuses feeds that differ in what the publisher states once", async () => {
    for (const bad of [
      variant({ network: "mainnet" }),
      variant({ observers: ["observer::1220bbbb"] }),
      variant({ declarationPackageId: "0".repeat(64) }),
      variant({ publisher: { ...a.context.config.publisher, displayName: "Other" } }),
      { feeds: [a.context, { ...b.context, baseUrl: `${ORIGIN}/elsewhere` }] },
    ]) {
      const res = await status("/.well-known/canton-asset-feed.json", bad);
      expect(res.status).toBe(503);
      expect(res.body).toContain("host_misconfigured");
    }
  });

  it("refuses no feed, a feed listed twice and a reserved feed id", () => {
    expect(() => hostFeeds({ feeds: [] })).toThrow(/no feed/);
    expect(() => hostFeeds({ feeds: [a.context, a.context] })).toThrow(/twice/);
    const keys = { ...a.context, bundled: { ...a.context.bundled, feedId: "keys" } };
    expect(() => hostFeeds(keys)).toThrow(/reserved/);
  });
});

describe("signing keys across feeds", () => {
  it("answers 503 when two feeds list one key id with different content", async () => {
    const forged = {
      key_id: a.keyId,
      alg: "ed25519" as const,
      public_key: `${"A".repeat(42)}A=`,
      status: "retired" as const,
      valid_from: "2026-01-01T00:00:00Z",
      valid_until: "2026-06-01T00:00:00Z",
    };
    const clash: FeedHost = {
      feeds: [
        a.context,
        { ...b.context, config: { ...b.context.config, configuredKeys: [forged] } },
      ],
    };
    for (const path of ["/.well-known/canton-asset-feed.json", `/keys/${a.keyId}`]) {
      const res = await status(path, clash);
      expect(res.status, path).toBe(503);
      expect(JSON.parse(res.body), path).toMatchObject({
        error: "host_misconfigured",
        message: `signing key ${a.keyId} is listed with different content`,
      });
    }
  });
});
