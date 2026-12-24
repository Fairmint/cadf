import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { fromBase64, sha256Hex, toBase64, utf8 } from "../../src/core/bytes.js";
import { canonicalize, parseStrictJson } from "../../src/core/canonical-json.js";
import {
  ed25519PublicKeyFromSeed,
  ed25519RawFromSpki,
  signingKeyIdFor,
} from "../../src/core/index.js";
import type { CadfItem, FeedDocument } from "../../src/core/types.js";
import type { SnapshotState } from "../../src/publisher/types.js";
import {
  activeKeyFor,
  buildArchive,
  buildAtom,
  bundledMethodologyFrom,
  DECLARATION_PACKAGE_NAME,
  DECLARATION_TEMPLATE,
  FeedHttpError,
  feedUrls,
  ifNoneMatchHits,
  logMembersFinder,
  MemoryFeedReader,
  methodologyText,
  parseSigningKeys,
  publishedSnapshotOf,
  publisherUrls,
  servedLog,
  signingKeys,
  strongEtag,
} from "../../src/server/index.js";
import { specifiers } from "../helpers/imports.js";
import { BASE_PATH, type FeedFixture, ORIGIN, publishedFeed, request } from "./fixture.js";

const SPKI_PREFIX = "302a300506032b6570032100";

describe("key ids (SPEC.md 7)", () => {
  const pub = ed25519PublicKeyFromSeed(new Uint8Array(32).fill(7));

  it("derive the key id from the feed id and the public key's SHA-256", () => {
    const id = signingKeyIdFor("example-equity", pub);
    expect(id).toMatch(/^example-equity-ed25519-[0-9a-f]{16}$/);
    expect(signingKeyIdFor("example-equity", pub)).toBe(id);
    expect(
      signingKeyIdFor("example-equity", ed25519PublicKeyFromSeed(new Uint8Array(32))),
    ).not.toBe(id);
    // A fixed vector, so the convention cannot drift.
    expect(signingKeyIdFor("example-equity", new Uint8Array(32))).toBe(
      "example-equity-ed25519-66687aadf862bd77",
    );
  });

  it("read the raw key from an Ed25519 SubjectPublicKeyInfo and refuse anything else", () => {
    const der = new Uint8Array([...Buffer.from(SPKI_PREFIX, "hex"), ...pub]);
    expect(Buffer.from(ed25519RawFromSpki(der)).equals(Buffer.from(pub))).toBe(true);
    expect(() => ed25519RawFromSpki(der.slice(0, 43))).toThrow(/not an Ed25519/);
    const p256 = new Uint8Array(der);
    p256[8] = 0x71;
    expect(() => ed25519RawFromSpki(p256)).toThrow(/not an Ed25519/);
  });

  it("make an active key whose public key is padded base64 of the raw key", () => {
    const k = activeKeyFor("example-equity", pub);
    expect(k.keyId).toBe(signingKeyIdFor("example-equity", pub));
    expect(k.publicKey).toBe(toBase64(pub));
    expect(fromBase64(k.publicKey)).toEqual(pub);
  });
});

describe("configured keys", () => {
  const key = {
    key_id: "example-equity-ed25519-0000000000000000",
    alg: "ed25519",
    public_key: `${"A".repeat(43)}=`,
    status: "retired",
    valid_from: "2026-01-01T00:00:00Z",
    valid_until: "2026-06-01T00:00:00Z",
  };

  it("parse a JSON array of signing keys", () => {
    expect(parseSigningKeys("", "KEYS")).toEqual({ keys: [], problems: [] });
    expect(parseSigningKeys(JSON.stringify([key]), "KEYS")).toEqual({ keys: [key], problems: [] });
  });

  it("name every problem after the label", () => {
    expect(parseSigningKeys("{", "EXAMPLE_KEYS").problems).toEqual(["EXAMPLE_KEYS is not JSON"]);
    expect(parseSigningKeys("{}", "EXAMPLE_KEYS").problems).toEqual([
      "EXAMPLE_KEYS must be a JSON array",
    ]);
    const { keys, problems } = parseSigningKeys(
      JSON.stringify([
        {},
        { ...key, extra: 1 },
        { ...key, valid_until: "soon" },
        key,
        { ...key, alg: "ml-dsa-65" },
        { ...key, public_key: "AAAA" },
        { ...key, valid_from: "2026-11-31T00:00:00Z", valid_until: "2026-12-32T00:00:00Z" },
        { ...key, valid_from: "2026-12-02T00:00:00Z", valid_until: "2026-12-01T00:00:00Z" },
      ]),
      "EXAMPLE_KEYS",
    );
    expect(keys).toEqual([key]);
    expect(problems).toEqual([
      "EXAMPLE_KEYS[0].key_id",
      "EXAMPLE_KEYS[0].alg must be ed25519 or ml-dsa-65",
      "EXAMPLE_KEYS[0].status must be active or retired",
      "EXAMPLE_KEYS[0].valid_from must be an RFC 3339 UTC time",
      "EXAMPLE_KEYS[0].valid_until must be an RFC 3339 UTC time or null",
      "EXAMPLE_KEYS[1] has unknown member extra",
      "EXAMPLE_KEYS[2].valid_until must be an RFC 3339 UTC time or null",
      "EXAMPLE_KEYS[4].public_key must be padded base64 of 1952 bytes",
      "EXAMPLE_KEYS[5].public_key must be padded base64 of 32 bytes",
      "EXAMPLE_KEYS[6].valid_from must be an RFC 3339 UTC time",
      "EXAMPLE_KEYS[6].valid_until must be an RFC 3339 UTC time or null",
      "EXAMPLE_KEYS[7].valid_until is before its valid_from",
    ]);
    expect(parseSigningKeys("[1]", "K").problems).toEqual(["K[0] is not an object"]);
  });

  it("list the active key after the configured ones unless configuration names it", () => {
    const active = {
      keyId: "example-equity-ed25519-ffffffffffffffff",
      alg: "ed25519" as const,
      publicKey: key.public_key,
    };
    const listed = signingKeys({
      config: { configuredKeys: [{ ...key, status: "retired" as const, alg: "ed25519" as const }] },
      active,
      firstUse: new Map([[active.keyId, "2027-01-01T00:31:10Z"]]),
      fallbackValidFrom: "2026-12-27T00:00:00Z",
    });
    expect(listed.map((k) => [k.key_id, k.status, k.valid_from])).toEqual([
      [key.key_id, "retired", key.valid_from],
      [active.keyId, "active", "2027-01-01T00:31:10Z"],
    ]);
    const named = signingKeys({
      config: {
        configuredKeys: [
          { ...key, status: "retired" as const, alg: "ed25519" as const, key_id: active.keyId },
        ],
      },
      active,
      firstUse: new Map(),
      fallbackValidFrom: "2026-12-27T00:00:00Z",
    });
    expect(named).toHaveLength(1);
    expect(named[0]?.status).toBe("retired");
  });
});

describe("methodology versions", () => {
  const current = bundledMethodologyFrom({
    feed_id: "example-equity",
    name: "example-v2",
    metrics: [
      { profile: "equity-aggregate/0.1" },
      { profile: "credit/0.1" },
      { profile: "equity-aggregate/0.1" },
    ],
  });
  const archived = '{"name":"example-v1"}';
  const archive = {
    get: async (key: string) =>
      key === "example-equity/methodology/example-v1.json" ? archived : null,
  };
  const text = (name: string, hashes: string[]) =>
    methodologyText({
      name,
      feedId: "example-equity",
      bundled: current,
      archive,
      publishedHashes: async () => new Set(hashes),
    });

  it("bundle the methodology's sorted profiles and canonical text", () => {
    expect(current.profiles).toEqual(["credit/0.1", "equity-aggregate/0.1"]);
    expect(current.text).toBe(
      '{"feed_id":"example-equity","metrics":[{"profile":"equity-aggregate/0.1"},{"profile":"credit/0.1"},{"profile":"equity-aggregate/0.1"}],"name":"example-v2"}',
    );
  });

  it("serve an archived version only when a published snapshot hashed it", async () => {
    expect(await text("example-v2", [])).toBe(current.text);
    expect(await text("example-v1", [])).toBeNull();
    expect(await text("example-v1", [sha256Hex(utf8(archived))])).toBe(archived);
    expect(await text("../example-v1", [sha256Hex(utf8(archived))])).toBeNull();
    expect(
      await methodologyText({
        name: "example-v1",
        feedId: "example-equity",
        bundled: current,
        archive: null,
        publishedHashes: async () => new Set([sha256Hex(utf8(archived))]),
      }),
    ).toBeNull();
  });
});

describe("methodologyText for a bundled file edited in place", () => {
  it("serves the text the published hash names, not the edited one", async () => {
    const bundled = bundledMethodologyFrom({
      feed_id: "f",
      name: "v1",
      metrics: [{ profile: "a/1" }],
    });
    const published = '{"feed_id":"f","metrics":[],"name":"v1"}';
    const text = (hashed: string[], archived: string | null) =>
      methodologyText({
        name: "v1",
        feedId: "f",
        bundled,
        archive: { get: async () => archived },
        publishedHashes: async () => new Set(hashed.map((t) => sha256Hex(utf8(t)))),
      });
    expect(await text([published], published)).toBe(published);
    // Nothing published yet, or the bundled file is the published one: as before.
    expect(await text([], published)).toBe(bundled.text);
    expect(await text([], null)).toBe(bundled.text);
    expect(await text([bundled.text, published], published)).toBe(bundled.text);
  });
});

describe("MemoryFeedReader", () => {
  let fx: FeedFixture;
  beforeAll(async () => {
    fx = await publishedFeed();
  });

  it("serves only published snapshots of its own feed", async () => {
    const all = fx.store.list(fx.methodology.feed_id);
    const published = all.flatMap((s) => {
      const p = publishedSnapshotOf(s);
      return p ? [p] : [];
    });
    expect(published.length).toBeGreaterThan(0);
    const unfinished: SnapshotState = { ...(all[0] as SnapshotState) };
    delete unfinished.publish;
    expect(publishedSnapshotOf(unfinished)).toBeNull();
    const reader = new MemoryFeedReader(fx.methodology.feed_id, [...published]);
    const far = "2100-01-01T00:00:00Z";
    expect(await reader.itemsAfter("other-feed", null, 10, far)).toEqual([]);
    expect(await reader.latestPublication("other-feed", far)).toBeNull();
    const items = await reader.itemsAfter(fx.methodology.feed_id, null, 10_000, far);
    expect(items.length).toBe(published.reduce((n, s) => n + s.items.length, 0));
    // Leaf order within a snapshot, every item at its committed leaf index.
    for (const i of items)
      expect(String(i.position.leafIndex)).toBe(i.item.evidence.anchor?.leaf_index);
    // An earlier `settledBefore` hides later snapshots.
    expect(
      await reader.itemsAfter(fx.methodology.feed_id, null, 10, "2000-01-01T00:00:00Z"),
    ).toEqual([]);
  });

  it("serves template and synchronizer ids in the archive only when configured to", async () => {
    const published = fx.store.list(fx.methodology.feed_id).flatMap((s) => {
      const p = publishedSnapshotOf(s);
      return p ? [p] : [];
    });
    const first = published[0];
    if (!first) throw new Error("no published snapshot");
    const withIds = {
      ...first,
      templateId: `${"ab".repeat(32)}:Cadf.Declaration:CadfDeclaration`,
      synchronizerId: "example-synchronizer::1220test",
    };
    const asOf = first.asOf;
    const log = await fx.context.reader.feedLog(fx.methodology.feed_id);
    if (!log) throw new Error("no log");
    const logMembers = logMembersFinder(servedLog(fx.methodology.feed_id, log));
    const off = buildArchive(fx.methodology.feed_id, asOf, [withIds], "https://x.invalid/m", {
      logMembers,
    });
    expect(off.snapshots[0]?.declaration).not.toHaveProperty("template_id");
    expect(off.snapshots[0]?.declaration).not.toHaveProperty("synchronizer_id");
    const on = buildArchive(fx.methodology.feed_id, asOf, [withIds], "https://x.invalid/m", {
      disclosureReference: true,
      logMembers,
    });
    expect(on.snapshots[0]?.declaration.template_id).toBe(withIds.templateId);
    expect(on.snapshots[0]?.declaration.synchronizer_id).toBe(withIds.synchronizerId);
  });

  it("serves items in leaf order whatever order the snapshots list them in", async () => {
    const published = fx.store.list(fx.methodology.feed_id).flatMap((s) => {
      const p = publishedSnapshotOf(s);
      return p ? [p] : [];
    });
    const shuffled = published.map((s) => ({ ...s, items: [...s.items].reverse() }));
    expect(shuffled.some((s) => s.items.length > 1)).toBe(true);
    const ordered = new MemoryFeedReader(fx.methodology.feed_id, published);
    const reader = new MemoryFeedReader(fx.methodology.feed_id, shuffled);
    const feed = fx.methodology.feed_id;
    const far = "2100-01-01T00:00:00Z";
    expect(await reader.itemsAfter(feed, null, 10_000, far)).toEqual(
      await ordered.itemsAfter(feed, null, 10_000, far),
    );
    expect(await reader.latestPublication(feed, far)).toEqual(
      await ordered.latestPublication(feed, far),
    );
    for (const asOf of new Set(published.map((s) => s.asOf))) {
      const on = await reader.snapshotsOn(feed, asOf);
      expect(on).toEqual(await ordered.snapshotsOn(feed, asOf));
      for (const s of on) {
        const leaves = s.items.map((i) => Number(i.evidence.anchor?.leaf_index));
        expect(leaves).toEqual([...leaves].sort((a, b) => a - b));
      }
    }
  });

  it("reports each key's first use and every published methodology hash", async () => {
    const reader = fx.context.reader;
    const first = await reader.keyFirstUse(fx.methodology.feed_id);
    expect([...first.keys()]).toEqual([fx.keyId]);
    expect((await reader.methodologyHashes(fx.methodology.feed_id)).size).toBe(1);
  });
});

describe("documents", () => {
  it("name the declaration template by package name", () => {
    expect(DECLARATION_PACKAGE_NAME).toBe("cadf-declaration");
    expect(DECLARATION_TEMPLATE).toBe("Cadf.Declaration:CadfDeclaration");
  });

  it("build the publisher-wide URLs at the base and the feed's under /<feed_id>/", () => {
    const u = feedUrls("https://feed.example", "example-equity");
    expect(u.discovery).toBe("https://feed.example/.well-known/canton-asset-feed.json");
    expect(u.methodology("a b")).toBe("https://feed.example/methodology/a%20b");
    expect(u.key("k/1")).toBe("https://feed.example/keys/k%2F1");
    expect(u.feed).toBe("https://feed.example/example-equity/feed.json");
    expect(u.atom).toBe("https://feed.example/example-equity/feed.atom");
    expect(u.archiveTemplate).toBe("https://feed.example/example-equity/archive/{as_of}");
    expect(u.archive("2027-01-02T00:00:00Z")).toBe(
      "https://feed.example/example-equity/archive/2027-01-02T00:00:00Z",
    );
    const p = publisherUrls("https://feed.example");
    expect([p.discovery, p.methodology("a b"), p.key("k/1")]).toEqual([
      u.discovery,
      u.methodology("a b"),
      u.key("k/1"),
    ]);
  });

  it("match If-None-Match under weak comparison", () => {
    expect(ifNoneMatchHits(undefined, '"a"')).toBe(false);
    expect(ifNoneMatchHits('"b", W/"a"', '"a"')).toBe(true);
    expect(ifNoneMatchHits(" * ", '"a"')).toBe(true);
    expect(ifNoneMatchHits('"b"', '"a"')).toBe(false);
  });

  it("carry the status and a stable code on a refusal", () => {
    const e = new FeedHttpError(404, "key_not_found", "no signing key x");
    expect(e).toBeInstanceOf(Error);
    expect([e.status, e.code, e.message, e.name]).toEqual([
      404,
      "key_not_found",
      "no signing key x",
      "FeedHttpError",
    ]);
  });

  it("date Atom entries by as_of and state a flow's period only (SPEC.md 9.3)", () => {
    const flow = parseStrictJson(
      readFileSync(new URL("../../spec/examples/item-flow.json", import.meta.url), "utf8"),
    ) as unknown as CadfItem;
    const entry = (over: Partial<CadfItem>) => {
      const page = {
        feed_id: "f",
        generated_at: "2027-01-03T01:00:00Z",
        publisher: { party_id: "p", display_name: "P" },
        items: [{ ...flow, ...over }],
      };
      const atom = buildAtom(page as FeedDocument, feedUrls("https://feed.example", "f"));
      return {
        updated: /<entry>[\s\S]*<updated>(.*)<\/updated>/.exec(atom)?.[1],
        summary: /<summary>(.*)<\/summary>/.exec(atom)?.[1],
      };
    };
    const day = entry({});
    expect(day.updated).toBe(flow.as_of);
    expect(day.summary).toBe(
      `equity-aggregate/shares_issued = ${flow.value} shares from 2026-12-31 to 2027-01-01 UTC, end excluded. Rules: none.`,
    );
    const quarter = entry({
      as_of: "2027-01-03T00:00:00Z",
      period_start: "2026-10-01T00:00:00Z",
      period_end: "2027-01-01T00:00:00Z",
    });
    expect(quarter.updated).toBe("2027-01-03T00:00:00Z");
    expect(quarter.summary).toContain("from 2026-10-01 to 2027-01-01 UTC, end excluded.");
    expect(quarter.summary).not.toMatch(/held|as of/i);
    const hour = entry({
      period_start: "2026-12-31T22:00:00Z",
      period_end: "2026-12-31T23:00:00Z",
    });
    expect(hour.summary).toContain("from 2026-12-31 22:00 to 2026-12-31 23:00 UTC, end excluded.");
  });

  it("serve the same bytes for the same published state", async () => {
    const fx = await publishedFeed();
    const paths = [
      "/.well-known/canton-asset-feed.json",
      "/example-equity/feed.json",
      "/example-equity/feed.json?since=start&limit=4",
      "/example-equity/feed.atom",
      "/example-equity/feed.atom?since=start",
      "/example-equity/archive/2026-12-31T00:00:00Z",
      "/example-equity/archive/2027-01-02T00:00:00Z",
      "/example-equity/log",
      `/methodology/${fx.methodology.name}`,
      `/keys/${fx.keyId}`,
    ];
    // Locks the served bytes, which every consumer caches by ETag. A change
    // shows as a readable diff of the document under __snapshots__/served/.
    for (const p of paths) {
      const res = await request(fx.context, `${ORIGIN}${BASE_PATH}${p}`);
      expect(res.status, p).toBe(200);
      expect(res.headers.get("etag"), p).toBe(strongEtag(res.body));
      const slug = p
        .replace(fx.keyId, "active-key")
        .replace(/^[/.]+/, "")
        .replace(/[^a-z0-9.-]+/gi, "_");
      if (p.includes("feed.atom")) {
        await expect(res.body).toMatchFileSnapshot(`__snapshots__/served/${slug}.xml`);
        continue;
      }
      // Canonical JSON is one line; the snapshot is indented, and the
      // canonical check makes it pin the exact bytes all the same.
      const doc = parseStrictJson(res.body);
      expect(canonicalize(doc), p).toBe(res.body);
      await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot(
        `__snapshots__/served/${slug}.json`,
      );
    }
  });
});

describe("purity", () => {
  it("src/server imports only core, rules, publisher types, its own files and node:*", () => {
    const dir = new URL("../../src/server/", import.meta.url);
    const allowed =
      /^(\.\/[a-z-]+\.js|\.\.\/(core|internal)\/[a-z-]+\.js|\.\.\/rules\/[a-z-]+\.js|\.\.\/publisher\/types\.js|node:[a-z]+)$/;
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      // No package import at all (no `@fairmint/*`, no database client): only relative files and node:*.
      // test/imports.test.ts checks the same for the whole package, and that package.json
      // declares no dependencies.
      for (const s of specifiers(fileURLToPath(new URL(f, dir))))
        expect(s, `${f} imports ${s}`).toMatch(allowed);
    }
  });

  it("core and rules never import the server", () => {
    for (const sub of ["core", "rules", "publisher", "validate"]) {
      const dir = new URL(`../../src/${sub}/`, import.meta.url);
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
        expect(readFileSync(new URL(f, dir), "utf8"), `${sub}/${f}`).not.toMatch(/\/server\//);
      }
    }
  });
});
