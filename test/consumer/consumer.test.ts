/**
 * `@fairmint/cadf/consumer` against a fake publisher built from the spec's
 * example documents and the test vectors (synthetic data only).
 */
import { describe, expect, it } from "vitest";
import {
  ConsumerError,
  type Discovery,
  discover,
  discoveryUrl,
  ItemStore,
  initialPollState,
  type JsonObject,
  MethodologyCache,
  pollFeed,
  selectFeed,
  syncFeed,
  type VerifyContext,
  verifyArchive,
  verifyItem,
} from "../../src/consumer/index.js";
import { itemLeafHash } from "../../src/core/item.js";
import type { CadfItem } from "../../src/core/types.js";
import {
  BASE,
  copy,
  example,
  exampleItems,
  type FakePublisher,
  fakePublisher,
  resign,
} from "./publisher.js";

async function setup(publisher: FakePublisher = fakePublisher()) {
  const discovery = await discover(BASE, { fetch: publisher.fetch });
  const feed = selectFeed(discovery);
  const context: VerifyContext = {
    discovery,
    feed,
    methodologies: new MethodologyCache({ fetch: publisher.fetch }),
  };
  return { publisher, discovery, feed, context };
}

function item(items: JsonObject[], i: number): JsonObject {
  const found = items[i];
  if (!found) throw new Error(`no item ${i}`);
  return found;
}

function evidence(x: JsonObject): JsonObject {
  return x.evidence as JsonObject;
}

function anchor(x: JsonObject): JsonObject {
  return evidence(x).anchor as JsonObject;
}

describe("discover", () => {
  it("reads the discovery document at the base URL and lists its keys", async () => {
    const { discovery, feed } = await setup();
    expect(discovery.url).toBe(`${BASE}/.well-known/canton-asset-feed.json`);
    expect([...discovery.keys.keys()]).toEqual(["cadf-test-vector-key-0"]);
    expect(feed.feed_url).toBe(`${BASE}/example-equity/feed.json`);
    expect(discoveryUrl(`${BASE}//`)).toBe(discovery.url);
    expect(discoveryUrl(discovery.url)).toBe(discovery.url);
  });

  it("selects a feed by id, and refuses an unknown or an unnamed one among several", async () => {
    const { discovery } = await setup();
    expect(selectFeed(discovery, "example-equity").feed_id).toBe("example-equity");
    expect(() => selectFeed(discovery, "other")).toThrow(ConsumerError);
    const [only] = discovery.document.feeds;
    if (!only) throw new Error("no feed");
    const two: Discovery = {
      ...discovery,
      document: { ...discovery.document, feeds: [only, { ...only, feed_id: "other" }] },
    };
    expect(() => selectFeed(two)).toThrow(/2 feeds/);
    expect(selectFeed(two, "other").feed_id).toBe("other");
  });

  it("refuses a duplicate member, a number, a schema error or an HTTP error", async () => {
    const publisher = fakePublisher();
    const path = "/.well-known/canton-asset-feed.json";
    const text = JSON.stringify(publisher.model.discovery);
    for (const [body, pattern] of [
      [text.replace('"network":"devnet"', '"network":"devnet","network":"mainnet"'), /duplicate/],
      [text.replace('"observer_parties":[]', '"observer_parties":[],"x":1'), /no numbers/],
      [text.replace('"network":"devnet"', '"network":"elsewhere"'), /valid discovery/],
    ] as const) {
      publisher.model.raw.set(path, body);
      await expect(discover(BASE, { fetch: publisher.fetch })).rejects.toThrow(pattern);
    }
    await expect(discover("https://nowhere.example", { fetch: publisher.fetch })).rejects.toThrow(
      /HTTP 404/,
    );
  });
});

describe("pollFeed", () => {
  it("starts at start, follows next while has_more, and returns the cursor to store", async () => {
    const { publisher, feed } = await setup();
    const first = await pollFeed(feed, null, { fetch: publisher.fetch });
    expect(first.items.map((i) => i.item_id)).toEqual(exampleItems().map((i) => i.item_id));
    expect(first.pages).toBe(3);
    expect(first.state).toEqual({ cursor: "i6", etag: null });
    expect(first.supersessions).toHaveLength(1);
    expect(publisher.log.filter((l) => l.startsWith("/example-equity/"))).toEqual([
      "/example-equity/feed.json?since=start",
      "/example-equity/feed.json?since=i2",
      "/example-equity/feed.json?since=i4",
    ]);
  });

  it("keeps the empty page's ETag, so an idle poll is one 304", async () => {
    const { publisher, feed } = await setup();
    const first = await pollFeed(feed, initialPollState(), { fetch: publisher.fetch });
    const idle = await pollFeed(feed, first.state, { fetch: publisher.fetch });
    expect(idle.items).toEqual([]);
    expect(idle.notModified).toBe(false);
    expect(idle.state.cursor).toBe(first.state.cursor);
    expect(idle.state.etag).toMatch(/^"[0-9a-f]{64}"$/);
    publisher.log.length = 0;
    const cached = await pollFeed(feed, idle.state, { fetch: publisher.fetch });
    expect(cached.notModified).toBe(true);
    expect(cached.state).toEqual(idle.state);
    expect(publisher.log).toEqual(["/example-equity/feed.json?since=i6 (If-None-Match)"]);

    // Something is published: the conditional request gets 200 and the new items.
    const extra = await resign({ ...item(exampleItems(), 0), value: "7" });
    publisher.model.items.push(extra);
    const fresh = await pollFeed(feed, cached.state, { fetch: publisher.fetch });
    expect(fresh.notModified).toBe(false);
    expect(fresh.items).toEqual([extra]);
    expect(fresh.state).toEqual({ cursor: "i7", etag: null });
  });

  it("stops at maxPages with the state after the last page read", async () => {
    const { publisher, feed } = await setup();
    const part = await pollFeed(feed, null, { fetch: publisher.fetch, maxPages: 2 });
    expect(part.complete).toBe(false);
    expect(part.items).toHaveLength(4);
    const rest = await pollFeed(feed, part.state, { fetch: publisher.fetch });
    expect(rest.items).toHaveLength(2);
    expect(rest.complete).toBe(true);
  });

  it("refuses a page of another feed or a page that does not move", async () => {
    const { publisher, feed } = await setup();
    await expect(pollFeed({ ...feed, feed_id: "other" }, null, publisher)).rejects.toThrow(
      /not a feed page of other/,
    );
    const page = JSON.stringify({
      feed_id: "example-equity",
      next: "start",
      has_more: true,
      supersessions: [],
      items: [exampleItems()[0]],
    });
    publisher.model.raw.set("/example-equity/feed.json", page);
    await expect(pollFeed(feed, null, publisher)).rejects.toThrow(/its own cursor/);
  });
});

describe("verifyItem", () => {
  it("verifies every example item, the correction included", async () => {
    const { context } = await setup();
    for (const raw of exampleItems()) {
      const v = await verifyItem(raw, context);
      expect(v.ok, JSON.stringify(v.checks)).toBe(true);
      expect(v.warnings).toEqual([]);
    }
  });

  it("a tampered value fails both inclusion and the signature", async () => {
    const { context } = await setup();
    const v = await verifyItem({ ...item(exampleItems(), 0), value: "1" }, context);
    expect(v.ok).toBe(false);
    expect(v.checks.inclusion.status).toBe("fail");
    expect(v.checks.signature.problems.join()).toMatch(/bad signature/);
  });

  it("a re-signed tampered value keeps a good signature but fails inclusion", async () => {
    const { context } = await setup();
    const v = await verifyItem(await resign({ ...item(exampleItems(), 0), value: "1" }), context);
    expect(v.checks.signature.status).toBe("pass");
    expect(v.checks.inclusion.status).toBe("fail");
    expect(v.ok).toBe(false);
  });

  it("a tampered anchor keeps the leaf but fails the signature", async () => {
    const { context } = await setup();
    const raw = item(exampleItems(), 0);
    const tampered = {
      ...raw,
      evidence: { ...evidence(raw), anchor: { ...anchor(raw), update_id: "1220ffff" } },
    };
    const v = await verifyItem(tampered, context);
    expect(v.checks.inclusion.status).toBe("pass");
    expect(v.checks.signature.status).toBe("fail");
  });

  it("a path replayed at another leaf index fails the shape check", async () => {
    const { context } = await setup();
    const raw = item(exampleItems(), 0);
    const moved = await resign({
      ...raw,
      evidence: { ...evidence(raw), anchor: { ...anchor(raw), leaf_index: "1" } },
    });
    const v = await verifyItem(moved, context);
    expect(v.checks.signature.status).toBe("pass");
    expect(v.checks.inclusion.problems.join()).toMatch(/inclusion path/);
  });

  it("refuses an unknown key and a key not valid at the anchor's record time", async () => {
    const { discovery, context } = await setup();
    const raw = item(exampleItems(), 0);
    const [key] = discovery.document.signing_keys;
    if (!key) throw new Error("no key");
    const late: VerifyContext = {
      ...context,
      discovery: {
        ...discovery,
        keys: new Map([[key.key_id, { ...key, valid_from: "2030-01-01T00:00:00Z" }]]),
      },
    };
    expect((await verifyItem(raw, late)).checks.signature.problems.join()).toMatch(/validity/);
    const none: VerifyContext = { ...context, discovery: { ...discovery, keys: new Map() } };
    expect((await verifyItem(raw, none)).checks.signature.problems.join()).toMatch(/missing key/);
  });

  it("fails the methodology check on an edited methodology, and on an undeclared unit", async () => {
    const publisher = fakePublisher();
    publisher.model.methodology = {
      ...example("methodology.json"),
      description: "Edited after publication.",
    };
    const { context } = await setup(publisher);
    const v = await verifyItem(item(exampleItems(), 0), context);
    expect(v.checks.methodology.problems.join()).toMatch(/does not resolve/);

    const ok = await setup();
    const unit = await verifyItem({ ...item(exampleItems(), 0), unit: "usd" }, ok.context);
    expect(unit.checks.methodology.problems.join()).toMatch(/unit usd/);
  });

  it("fails a methodology it cannot read, and reads it again next time", async () => {
    const publisher = fakePublisher();
    publisher.model.raw.set("/methodology/example-equity-0.1", "{");
    const { context } = await setup(publisher);
    const raw = item(exampleItems(), 0);
    expect((await verifyItem(raw, context)).checks.methodology.status).toBe("fail");
    publisher.model.raw.delete("/methodology/example-equity-0.1");
    expect((await verifyItem(raw, context)).ok).toBe(true);
  });

  it("fails the schema for a __proto__ member, an unknown member and a JSON number", async () => {
    const { context } = await setup();
    const raw = item(exampleItems(), 0);
    const proto = JSON.parse(JSON.stringify(raw).replace(/^\{/, '{"__proto__":{"value":"9"},'));
    for (const bad of [proto, { ...raw, note: "x" }, { ...raw, value: 1 }]) {
      const v = await verifyItem(bad, context);
      expect(v.ok).toBe(false);
      expect(v.item).toBeNull();
      expect(v.checks.schema.status).toBe("fail");
      expect(v.checks.signature.problems.join()).toMatch(/not checked/);
    }
  });
});

describe("verifyArchive", () => {
  it("rebuilds every snapshot of the example archive and binds the feed items", async () => {
    const { publisher, discovery, feed } = await setup();
    const a = await verifyArchive(feed, "2026-12-31", {
      discovery,
      fetch: publisher.fetch,
      bind: exampleItems(),
    });
    expect(a.ok, JSON.stringify([a.problems, a.snapshots, a.bindings])).toBe(true);
    expect(a.url).toBe(`${BASE}/example-equity/archive/2026-12-31`);
    expect(a.snapshots.map((s) => s.revision)).toEqual(["1", "2"]);
    expect(a.bindings).toHaveLength(6);
  });

  const snapshot = (p: FakePublisher, i: number) => {
    const s = (p.model.archive.snapshots as JsonObject[])[i];
    if (!s) throw new Error(`no snapshot ${i}`);
    return s;
  };

  it("fails a snapshot that lists an item twice, drops a padding leaf or names another key", async () => {
    for (const change of [
      (s: JsonObject) => {
        const items = s.items as JsonObject[];
        s.items = [...items, copy(item(items, 0))];
      },
      (s: JsonObject) => {
        s.padding_leaves = (s.padding_leaves as string[]).slice(1);
      },
      (s: JsonObject) => {
        s.signing_key_id = "another-key";
      },
    ]) {
      const { publisher, discovery, feed } = await setup();
      change(snapshot(publisher, 0));
      const a = await verifyArchive(feed, "2026-12-31", { discovery, fetch: publisher.fetch });
      expect(a.ok).toBe(false);
      expect(a.snapshots[0]?.ok).toBe(false);
    }
  });

  it("fails a re-signed item with its own one-leaf root under the declaration's contract id", async () => {
    const { publisher, discovery, feed } = await setup();
    const raw = item(exampleItems(), 0);
    const forged = await resign({
      ...raw,
      value: "1",
      evidence: {
        ...evidence(raw),
        anchor: { ...anchor(raw), tree_size: "1", leaf_index: "0", inclusion_path: [] },
      },
    });
    // Its own anchor folds (a one-leaf tree's root is the leaf), so only the archive catches it.
    const leafRoot = itemLeafHash(forged as unknown as CadfItem, anchor(raw).leaf_salt as string);
    const selfRooted = await resign({
      ...forged,
      evidence: { ...evidence(forged), anchor: { ...anchor(forged), merkle_root: leafRoot } },
    });
    const a = await verifyArchive(feed, "2026-12-31", {
      discovery,
      fetch: publisher.fetch,
      bind: [selfRooted, raw],
    });
    expect(a.bindings[0]?.ok).toBe(false);
    expect(a.bindings[0]?.problems.join()).toMatch(/wrong root/);
    expect(a.bindings[1]?.ok).toBe(true);
  });

  it("fails an item whose content differs from the archive's item of the same id", async () => {
    const { publisher, discovery, feed } = await setup();
    const archived = item(snapshot(publisher, 0).items as JsonObject[], 0);
    (snapshot(publisher, 0).items as JsonObject[])[0] = await resign({
      ...archived,
      trust: "recomputed",
    });
    const a = await verifyArchive(feed, "2026-12-31", {
      discovery,
      fetch: publisher.fetch,
      bind: [item(exampleItems(), 0)],
    });
    expect(a.bindings[0]?.problems.join()).toMatch(/differs from the archived item/);
  });

  it("an unreadable archive fails every binding", async () => {
    const { publisher, discovery, feed } = await setup();
    const a = await verifyArchive(feed, "2026-12-30", {
      discovery,
      fetch: publisher.fetch,
      bind: exampleItems(),
    });
    expect(a.ok).toBe(false);
    expect(a.problems.join()).toMatch(/HTTP 404/);
    expect(a.bindings.every((b) => !b.ok)).toBe(true);
  });
});

describe("syncFeed", () => {
  it("polls, verifies, binds and stores the example feed; the effective items apply the correction", async () => {
    const { publisher, discovery, feed } = await setup();
    const store = new ItemStore();
    const methodologies = new MethodologyCache({ fetch: publisher.fetch });
    const run = await syncFeed({
      discovery,
      feed,
      store,
      state: null,
      fetch: publisher.fetch,
      methodologies,
    });
    expect(run.items.every((i) => i.verification.ok && i.archiveProblems.length === 0)).toBe(true);
    expect(run.items.map((i) => i.added.outcome)).toEqual(Array(6).fill("added"));
    const effective = store.effective().map((i) => i.item_id);
    const replaced = "example-equity:example.com/companies_onboarded_count:all:2026-12-31";
    expect(effective).toHaveLength(5);
    expect(effective).not.toContain(replaced);
    expect(effective).toContain(`${replaced}:r2`);
    expect(store.replacementsOf(replaced)).toEqual([`${replaced}:r2`]);

    // The methodology was fetched once for six items.
    expect(publisher.log.filter((l) => l.startsWith("/methodology/"))).toHaveLength(1);

    const again = await syncFeed({
      discovery,
      feed,
      store,
      state: run.state,
      fetch: publisher.fetch,
    });
    expect(again.items).toEqual([]);
    const idle = await syncFeed({
      discovery,
      feed,
      store,
      state: again.state,
      fetch: publisher.fetch,
    });
    expect(idle.notModified).toBe(true);
  });
});
