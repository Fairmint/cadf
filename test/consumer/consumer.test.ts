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
  type FetchLike,
  ItemStore,
  type ItemStoreState,
  initialPollState,
  isJsonObject,
  type JsonObject,
  MethodologyCache,
  pollFeed,
  selectFeed,
  syncFeed,
  type VerifyContext,
  verifyArchive,
  verifyItem,
  verifyLog,
} from "../../src/consumer/index.js";
import type { JsonValue } from "../../src/core/canonical-json.js";
import { itemLeafHash } from "../../src/core/item.js";
import type { CadfItem } from "../../src/core/types.js";
import { bundledProfiles } from "../../src/validate/index.js";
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
      [text.replace('"network":"devnet"', '"network":""'), /valid discovery/],
      [
        text.replace('"spec_version":"0.4"', '"spec_version":"0.3"'),
        /serves spec_version 0\.3; this consumer reads 0\.4/,
      ],
    ] as const) {
      publisher.model.raw.set(path, body);
      await expect(discover(BASE, { fetch: publisher.fetch })).rejects.toThrow(pattern);
    }
    await expect(discover("https://nowhere.example", { fetch: publisher.fetch })).rejects.toThrow(
      /HTTP 404/,
    );
  });
});

describe("the default fetch", () => {
  it("calls globalThis.fetch as a method of globalThis, looked up at call time", async () => {
    const publisher = fakePublisher();
    const original = globalThis.fetch;
    const receivers: unknown[] = [];
    // Like a browser's fetch: refuse any receiver but the global object.
    function strictFetch(this: unknown, url: string, init: Parameters<FetchLike>[1]) {
      receivers.push(this);
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return publisher.fetch(url, init);
    }
    globalThis.fetch = strictFetch as unknown as typeof globalThis.fetch;
    try {
      const discovery = await discover(BASE);
      expect(discovery.keys.size).toBe(1);
      expect(receivers.length).toBeGreaterThan(0);
      expect(receivers.every((r) => r === globalThis)).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("pollFeed", () => {
  it("starts at start, follows next while has_more, and returns the cursor to store", async () => {
    const { publisher, discovery, feed } = await setup();
    const first = await pollFeed(feed, null, { fetch: publisher.fetch, discovery });
    expect(first.items.map((i) => (isJsonObject(i) ? i.item_id : null))).toEqual(
      exampleItems().map((i) => i.item_id),
    );
    expect(first.pages).toBe(4);
    expect(first.state).toEqual({ cursor: "i8", etag: null });
    expect(first.supersessions).toHaveLength(1);
    expect(publisher.log.filter((l) => l.startsWith("/example-equity/"))).toEqual([
      "/example-equity/feed.json?since=start",
      "/example-equity/feed.json?since=i2",
      "/example-equity/feed.json?since=i4",
      "/example-equity/feed.json?since=i6",
    ]);
  });

  it("keeps the empty page's ETag, so an idle poll is one 304", async () => {
    const { publisher, discovery, feed } = await setup();
    const first = await pollFeed(feed, initialPollState(), { fetch: publisher.fetch, discovery });
    const idle = await pollFeed(feed, first.state, { fetch: publisher.fetch, discovery });
    expect(idle.items).toEqual([]);
    expect(idle.notModified).toBe(false);
    expect(idle.state.cursor).toBe(first.state.cursor);
    expect(idle.state.etag).toMatch(/^"[0-9a-f]{64}"$/);
    publisher.log.length = 0;
    const cached = await pollFeed(feed, idle.state, { fetch: publisher.fetch, discovery });
    expect(cached.notModified).toBe(true);
    expect(cached.state).toEqual(idle.state);
    expect(publisher.log).toEqual(["/example-equity/feed.json?since=i8 (If-None-Match)"]);

    // Something is published: the conditional request gets 200 and the new items.
    const extra = await resign({ ...item(exampleItems(), 0), value: "7" });
    publisher.model.items.push(extra);
    const fresh = await pollFeed(feed, cached.state, { fetch: publisher.fetch, discovery });
    expect(fresh.notModified).toBe(false);
    expect(fresh.items).toEqual([extra]);
    expect(fresh.state).toEqual({ cursor: "i9", etag: null });
  });

  it("stops at maxPages with the state after the last page read", async () => {
    const { publisher, discovery, feed } = await setup();
    const part = await pollFeed(feed, null, { fetch: publisher.fetch, discovery, maxPages: 2 });
    expect(part.complete).toBe(false);
    expect(part.items).toHaveLength(4);
    const rest = await pollFeed(feed, part.state, { fetch: publisher.fetch, discovery });
    expect(rest.items).toHaveLength(4);
    expect(rest.complete).toBe(true);
  });

  it("refuses a page of another feed or a page that does not move", async () => {
    const { publisher, discovery, feed } = await setup();
    await expect(
      pollFeed({ ...feed, feed_id: "other" }, null, { fetch: publisher.fetch, discovery }),
    ).rejects.toThrow(/not a feed page of other/);
    const page = JSON.stringify({
      ...example("feed.json"),
      next: "start",
      has_more: true,
      supersessions: [],
      items: [exampleItems()[0]],
    });
    publisher.model.raw.set("/example-equity/feed.json", page);
    await expect(pollFeed(feed, null, { fetch: publisher.fetch, discovery })).rejects.toThrow(
      /its own cursor/,
    );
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

  it("reports an unknown profile as skipped, not passed, and does not fail the item for it", async () => {
    const { context } = await setup();
    const raw = copy(item(exampleItems(), 0));
    raw.profile = "acme/9.9";
    const v = await verifyItem(raw, context);
    expect(v.checks.profile).toEqual({ status: "skipped", problems: [] });
    expect(v.warnings.join()).toMatch(/acme\/9\.9/);
    expect(v.checks.schema.status).toBe("pass");
    const known = await verifyItem(item(exampleItems(), 0), context);
    expect(known.checks.profile.status).toBe("pass");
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
    const unit = await verifyItem(
      await resign({ ...item(exampleItems(), 0), unit: "usd" }),
      ok.context,
    );
    expect(unit.checks.methodology.problems.join()).toMatch(/unit usd/);
  });

  it("checks the kind and period against the methodology, as a failure that is not retried", async () => {
    const { context } = await setup();
    const flow = exampleItems().find((x) => x.period_start !== undefined);
    if (!flow) throw new Error("no flow in the example feed");
    expect((await verifyItem(flow, context)).checks.period.status).toBe("pass");

    const release = flow.release as JsonObject;
    const late = await verifyItem(
      await resign({ ...flow, release: { ...release, value_as_of: "2026-12-31T00:00:00Z" } }),
      context,
    );
    expect(late.checks.period.problems).toEqual([
      `value_as_of 2026-12-31T00:00:00Z is not the end of period ${flow.period_start}/${flow.period_end}`,
    ]);
    expect(late.ok).toBe(false);
    expect(late.retryable).toBe(false);

    const point = item(exampleItems(), 0);
    const withPeriod = await verifyItem(
      await resign({ ...point, period_start: flow.period_start, period_end: flow.period_end }),
      context,
    );
    expect(withPeriod.checks.period.problems).toEqual([
      `${point.metric} is a point and must not carry a period`,
    ]);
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

  it("checks the methodology document once for all its items, and again for another feed or other profiles", async () => {
    const { context } = await setup();
    const raw = item(exampleItems(), 0);
    const read = await context.methodologies.get(evidence(raw).methodology as string);
    if (!read.ok) throw new Error(read.problem);
    // An entry of no item: only the check of the whole document reads its rule.
    let checks = 0;
    const [entry] = read.methodology.metrics;
    if (!entry) throw new Error("no metrics");
    const { rule } = entry;
    const other = {
      ...entry,
      key: "example.com/other_count",
      get rule() {
        checks++;
        return rule;
      },
    };
    (read.methodology.metrics as unknown[]).push(other);
    expect((await verifyItem(raw, context)).ok).toBe(true);
    const once = checks;
    expect(once).toBeGreaterThan(0);
    for (const x of exampleItems()) expect((await verifyItem(x, context)).ok).toBe(true);
    expect(checks).toBe(once);
    const feed = { ...context.feed, feed_id: "other-feed" };
    const v = await verifyItem(raw, { ...context, feed });
    expect(v.checks.methodology.problems.join()).toMatch(
      /feed_id example-equity is not other-feed/,
    );
    expect(checks).toBe(2 * once);
    const profiles = [...bundledProfiles().values()];
    for (const x of exampleItems()) await verifyItem(x, { ...context, feed, profiles });
    expect(checks).toBe(3 * once);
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
    const a = await verifyArchive(feed, "2027-01-01T00:00:00Z", {
      discovery,
      fetch: publisher.fetch,
      bind: exampleItems(),
    });
    expect(a.ok, JSON.stringify([a.problems, a.snapshots, a.bindings])).toBe(true);
    expect(a.url).toBe(`${BASE}/example-equity/archive/2027-01-01T00:00:00Z`);
    expect(a.snapshots.map((s) => s.revision)).toEqual(["1", "2"]);
    expect(a.bindings).toHaveLength(8);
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
      const a = await verifyArchive(feed, "2027-01-01T00:00:00Z", {
        discovery,
        fetch: publisher.fetch,
      });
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
    const a = await verifyArchive(feed, "2027-01-01T00:00:00Z", {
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
    const a = await verifyArchive(feed, "2027-01-01T00:00:00Z", {
      discovery,
      fetch: publisher.fetch,
      bind: [item(exampleItems(), 0)],
    });
    expect(a.bindings[0]?.problems.join()).toMatch(/differs from the archived item/);
  });

  it("an unreadable archive fails every binding", async () => {
    const { publisher, discovery, feed } = await setup();
    const a = await verifyArchive(feed, "2026-12-31T00:00:00Z", {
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
    expect(run.items.map((i) => i.added.outcome)).toEqual(Array(8).fill("added"));
    expect(run.unconfirmedSupersessions).toEqual([]);
    const effective = store.effective().map((i) => i.itemId);
    const replaced = "example-equity:example.com/issuers_count:all:2027-01-01T00:00:00Z";
    expect(effective).toHaveLength(7);
    expect(effective).not.toContain(replaced);
    expect(effective).toContain(`${replaced}:r2`);
    expect(store.replacementsOf(replaced)).toEqual([`${replaced}:r2`]);

    // The methodology was fetched once for seven items.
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

describe("syncFeed after a network failure", () => {
  const archivePath = "/example-equity/archive/2027-01-01T00:00:00Z";

  it("verifies an item on a later sync when its first archive fetch failed", async () => {
    const { publisher, discovery, feed } = await setup();
    let down = true;
    const flaky: typeof publisher.fetch = async (url, init) =>
      down && new URL(url).pathname === archivePath
        ? { status: 503, headers: { get: () => null }, text: async () => "" }
        : publisher.fetch(url, init);
    const store = new ItemStore();
    const first = await syncFeed({ discovery, feed, store, state: null, fetch: flaky });
    expect(first.items.every((i) => i.archiveProblems.length > 0)).toBe(true);
    expect(store.effective()).toEqual([]);
    expect(store.pending()).toHaveLength(8);

    // Still down: nothing changes, and nothing is lost.
    const stillDown = await syncFeed({ discovery, feed, store, state: first.state, fetch: flaky });
    expect(stillDown.upgraded).toEqual([]);

    down = false;
    const later = await syncFeed({ discovery, feed, store, state: stillDown.state, fetch: flaky });
    expect(later.items).toEqual([]);
    expect(later.upgraded).toHaveLength(8);
    expect(store.pending()).toEqual([]);
    expect(store.effective()).toHaveLength(7);
  });

  it("reverify: false leaves unverified copies alone", async () => {
    const { publisher, discovery, feed } = await setup();
    const store = new ItemStore();
    for (const raw of exampleItems()) store.add(raw, { status: "pending" });
    const run = await syncFeed({
      discovery,
      feed,
      store,
      state: null,
      fetch: publisher.fetch,
      reverify: false,
    });
    // The polled items are replays that now verify, so they upgrade through add.
    expect(run.items.every((i) => i.added.outcome === "replay" && i.added.upgraded)).toBe(true);
    const idle = await syncFeed({
      discovery,
      feed,
      store: (() => {
        const s = new ItemStore();
        for (const raw of exampleItems()) s.add(raw, { status: "pending" });
        return s;
      })(),
      state: run.state,
      fetch: publisher.fetch,
      reverify: false,
    });
    expect(idle.upgraded).toEqual([]);
  });
});

describe("ItemStore unverified corrections", () => {
  const original = () => item(exampleItems(), 0);
  const correction = (): JsonObject => ({
    ...copy(original()),
    item_id: `${original().item_id as string}:r2`,
    replaces: original().item_id as string,
  });

  it("an unverified correction does not retire a verified item", () => {
    const store = new ItemStore();
    store.add(original(), { status: "verified" });
    store.add(correction(), { status: "pending" });
    expect(store.replacementsOf(original().item_id as string)).toEqual([]);
    expect(store.effective().map((i) => i.itemId)).toEqual([original().item_id]);
  });

  it("a supersession naming an unverified held item retires nothing, until it verifies", () => {
    const store = new ItemStore();
    const id = original().item_id as string;
    store.add(original(), { status: "verified" });
    store.add(correction(), { status: "pending" });
    store.addSupersessions([{ item_id: id, replaced_by: `${id}:r2` }]);
    expect(store.effective().map((i) => i.itemId)).toEqual([id]);
    expect(store.add(correction(), { status: "verified" }).upgraded).toBe(true);
    expect(store.effective().map((i) => i.itemId)).toEqual([`${id}:r2`]);
  });

  it("a replay upgrades an unverified copy but never downgrades a verified one", () => {
    const store = new ItemStore();
    store.add(original(), { status: "pending" });
    expect(store.add(original(), { status: "verified" }).upgraded).toBe(true);
    expect(store.add(original(), { status: "pending" }).upgraded).toBe(false);
    expect(store.copiesOf(original().item_id as string)[0]?.status).toBe("verified");
  });
});

describe("ItemStore holds its own frozen snapshot", () => {
  const first = () => item(exampleItems(), 0);

  it("changing the caller's object after add changes nothing held", () => {
    const raw = first();
    const value = raw.value;
    const store = new ItemStore();
    store.add(raw, { status: "verified" });
    const [held] = store.effective();
    const canonical = held?.canonical;
    raw.value = "999";
    raw.item_id = "changed";
    (raw.dimensions as JsonObject).changed = "x";
    const [after] = store.effective();
    expect(after?.raw.value).toEqual(value);
    expect(after?.itemId).toBe(first().item_id);
    expect(after?.raw.dimensions).toEqual(first().dimensions);
    expect(after?.canonical).toBe(canonical);
    // The original bytes are still a replay, not a conflict.
    expect(store.add(first(), { status: "verified" }).outcome).toBe("replay");
  });

  it("what a read returns cannot change the store", () => {
    const store = new ItemStore();
    store.add(first(), { status: "pending" });
    const id = first().item_id as string;
    const [copyHeld] = store.copiesOf(id);
    if (!copyHeld) throw new Error("not held");
    expect(Object.isFrozen(copyHeld)).toBe(true);
    expect(Object.isFrozen(copyHeld.raw)).toBe(true);
    expect(Object.isFrozen(copyHeld.raw.evidence)).toBe(true);
    expect(() => {
      (copyHeld.raw as JsonObject).value = "999";
    }).toThrow(TypeError);
    expect(() => {
      (copyHeld as { status: string }).status = "verified";
    }).toThrow(TypeError);
    (store.copiesOf(id) as unknown as unknown[]).length = 0;
    (store.pending() as unknown[]).length = 0;
    (store.conflicts() as Set<string>).add(id);
    expect(store.copiesOf(id)).toHaveLength(1);
    expect(store.pending()).toHaveLength(1);
    expect(store.conflicts().has(id)).toBe(false);
    const state = store.toJSON();
    expect(() => {
      (state.items[0]?.item as JsonObject).value = "999";
    }).toThrow(TypeError);
    expect(store.copiesOf(id)[0]?.raw.value).toEqual(first().value);
  });

  it("a store from fromJSON holds frozen snapshots too", () => {
    const store = new ItemStore();
    store.add(first(), { status: "verified" });
    const state = JSON.parse(JSON.stringify(store.toJSON())) as ReturnType<ItemStore["toJSON"]>;
    const restored = ItemStore.fromJSON(state);
    (state.items[0]?.item as JsonObject).value = "999";
    const [held] = restored.effective();
    expect(held?.raw.value).toEqual(first().value);
    expect(Object.isFrozen(held?.raw)).toBe(true);
  });

  it("a key named __proto__ stays a plain key in the snapshot", () => {
    const raw = JSON.parse('{"item_id":"x","__proto__":{"polluted":true}}') as JsonObject;
    const store = new ItemStore();
    store.add(raw, { status: "pending" });
    const [held] = store.copiesOf("x");
    expect(Object.getPrototypeOf(held?.raw)).toBe(Object.prototype);
    expect(Object.keys(held?.raw ?? {})).toContain("__proto__");
  });

  it("a cyclic object is not held", () => {
    const raw: JsonObject = { item_id: "x" };
    raw.self = raw;
    expect(new ItemStore().add(raw, { status: "verified" }).outcome).toBe("invalid");
  });

  it("a value JSON text cannot carry is not held", () => {
    class Box {
      readonly v = "1";
    }
    const sparse: JsonValue[] = ["a"];
    sparse[2] = "c";
    const getter = { item_id: "x" } as JsonObject;
    Object.defineProperty(getter, "value", { get: () => "1", enumerable: true });
    const arrayGetter: JsonValue[] = [];
    Object.defineProperty(arrayGetter, 0, { get: () => "1", enumerable: true });
    const bad: [string, unknown][] = [
      ["NaN", { item_id: "x", n: Number.NaN }],
      ["Infinity", { item_id: "x", n: Number.POSITIVE_INFINITY }],
      ["-Infinity", { item_id: "x", n: Number.NEGATIVE_INFINITY }],
      ["an array hole", { item_id: "x", list: sparse }],
      ["undefined in an array", { item_id: "x", list: ["a", undefined] }],
      ["undefined in an object", { item_id: "x", v: undefined }],
      ["a Date", { item_id: "x", at: new Date(0) }],
      ["a Map", { item_id: "x", m: new Map() }],
      ["a Set", { item_id: "x", s: new Set() }],
      ["a class instance", { item_id: "x", b: new Box() }],
      ["another prototype", { item_id: "x", o: Object.create({ inherited: "1" }) as object }],
      ["an array subclass", { item_id: "x", list: new (class extends Array<string> {})() }],
      ["a symbol", { item_id: "x", s: Symbol("s") }],
      ["a bigint", { item_id: "x", n: 1n }],
      ["a function", { item_id: "x", f: () => "1" }],
      ["an accessor property", getter],
      ["an accessor array element", { item_id: "x", list: arrayGetter }],
      ["a Date at the top", new Date(0)],
    ];
    for (const [name, input] of bad) {
      const store = new ItemStore();
      expect(store.add(input as JsonValue, { status: "verified" }).outcome, name).toBe("invalid");
      expect(store.size, name).toBe(0);
    }
  });

  it("a null-prototype object is held as a plain object", () => {
    const raw = Object.assign(Object.create(null) as JsonObject, { item_id: "x", v: "1" });
    const store = new ItemStore();
    expect(store.add(raw, { status: "verified" }).outcome).toBe("added");
    expect(Object.getPrototypeOf(store.copiesOf("x")[0]?.raw)).toBe(Object.prototype);
  });

  it("every held copy round-trips through toJSON and JSON text with the same bytes", () => {
    const store = new ItemStore();
    // An item with a canonical form, and two with none (JSON numbers): one
    // conflicted beside a canonical copy, one alone.
    for (const raw of exampleItems()) store.add(raw, { status: "verified" });
    const id = first().item_id as string;
    store.add({ ...first(), n: 1.5, zero: -0, list: [1, "a", null, true] }, { status: "pending" });
    store.add({ item_id: "numbers", n: 1e21, list: [[], {}] }, { status: "pending" });
    store.addSupersessions([{ item_id: id, replaced_by: "numbers" }]);
    const text = JSON.stringify(store.toJSON());
    const restored = ItemStore.fromJSON(JSON.parse(text) as ItemStoreState);
    expect(JSON.stringify(restored.toJSON())).toBe(text);
    for (const ident of [id, "numbers"]) {
      const before = store.copiesOf(ident);
      const after = restored.copiesOf(ident);
      expect(after.map((c) => JSON.stringify(c.raw))).toEqual(
        before.map((c) => JSON.stringify(c.raw)),
      );
      expect(after.map((c) => c.canonical)).toEqual(before.map((c) => c.canonical));
      expect(after.map((c) => c.status)).toEqual(before.map((c) => c.status));
    }
    expect([...restored.conflicts()].sort()).toEqual([...store.conflicts()].sort());
    // Every restored copy is a replay of the bytes it was restored from.
    for (const { item } of store.toJSON().items)
      expect(
        restored.add(JSON.parse(JSON.stringify(item)) as JsonValue, { status: "pending" }).outcome,
      ).toBe("replay");
  });

  it("syncFeed re-checks the stored bytes, not an object the caller changed", async () => {
    const { publisher, discovery, feed } = await setup();
    const store = new ItemStore();
    const raws = exampleItems();
    for (const raw of raws) store.add(raw, { status: "pending" });
    // Tampering with the caller's objects after add cannot reach the store:
    // the re-check verifies the held bytes, which are the publisher's.
    for (const raw of raws) raw.value = "999";
    // From the end of the feed: nothing new to poll, only the held copies to re-check.
    const end = await pollFeed(feed, null, { fetch: publisher.fetch, discovery });
    const run = await syncFeed({
      discovery,
      feed,
      store,
      state: end.state,
      fetch: publisher.fetch,
    });
    expect(run.items).toEqual([]);
    expect(run.upgraded).toHaveLength(8);
    expect(store.effective().every((s) => s.raw.value !== "999")).toBe(true);
  });
});

describe("ItemStore limits on unverified copies", () => {
  const variant = (id: string, n: number): JsonObject => ({ item_id: id, value: String(n) });

  it("drops an unsigned pending copy before a signed one under the same id", () => {
    const store = new ItemStore();
    store.add(variant("x", 0), { status: "pending", signed: true });
    for (let n = 1; n <= 20; n++) store.add(variant("x", n), { status: "pending" });
    const held = store.copiesOf("x");
    expect(held).toHaveLength(8);
    expect(held.filter((c) => c.status === "pending" && c.signed).map((c) => c.raw.value)).toEqual([
      "0",
    ]);
  });

  it("holds at most 1000 rejected or unsigned copies across ids, rejected ones dropped first", () => {
    const store = new ItemStore();
    store.add(variant("signed", 0), { status: "pending", signed: true });
    for (let n = 0; n < 1100; n++)
      store.add(variant(`forged-${n}`, n), { status: n % 2 === 0 ? "rejected" : "pending" });
    expect(store.pending().length + store.rejected().length).toBe(1001);
    expect(store.rejected()).toHaveLength(450);
    expect(store.copiesOf("signed")).toHaveLength(1);
    expect(store.size).toBe(1001);
  });

  it("never drops a signed pending copy for the total, however many there are", () => {
    const store = new ItemStore();
    for (let n = 0; n < 2500; n++)
      store.add(variant(`signed-${n}`, n), { status: "pending", signed: true });
    for (let n = 0; n < 1200; n++) store.add(variant(`forged-${n}`, n), { status: "rejected" });
    expect(store.pending()).toHaveLength(2500);
    expect(store.rejected()).toHaveLength(1000);
    // A restored store counts the same copies.
    const restored = ItemStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    for (let n = 0; n < 10; n++) restored.add(variant(`more-${n}`, n), { status: "rejected" });
    restored.add(item(exampleItems(), 0), { status: "pending" });
    expect(restored.pending()).toHaveLength(2501);
    expect(restored.rejected()).toHaveLength(999);
    // A copy that verifies stops counting, so one more fits.
    restored.add(item(exampleItems(), 0), { status: "verified" });
    expect(restored.rejected()).toHaveLength(999);
    restored.add(variant("last", 1), { status: "rejected" });
    expect(restored.rejected()).toHaveLength(1000);
  });
});

describe("ItemStore page supersessions", () => {
  const a = () => item(exampleItems(), 0);
  const b = () => item(exampleItems(), 1);

  it("a supersession naming a verified item that does not replace the retired one retires nothing", () => {
    const store = new ItemStore();
    store.add(a(), { status: "verified" });
    store.add(b(), { status: "verified" });
    const unsigned = { item_id: a().item_id as string, replaced_by: b().item_id as string };
    store.addSupersessions([unsigned]);
    expect(store.replacementsOf(a().item_id as string)).toEqual([]);
    expect(store.effective().map((i) => i.itemId)).toContain(a().item_id);
    expect(store.unconfirmedSupersessions()).toEqual([unsigned]);
    const restored = ItemStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(restored.effective().map((i) => i.itemId)).toContain(a().item_id);
    expect(restored.unconfirmedSupersessions()).toEqual([unsigned]);
  });

  it("a supersession naming a verified correction of another item retires nothing", () => {
    const items = exampleItems();
    const correction = items.find((i) => typeof i.replaces === "string");
    if (!correction) throw new Error("no correction");
    const store = new ItemStore();
    for (const i of items) store.add(i, { status: "verified" });
    const other = items.find((i) => i !== correction && i.item_id !== correction.replaces);
    if (!other) throw new Error("no other item");
    store.addSupersessions([
      { item_id: other.item_id as string, replaced_by: correction.item_id as string },
    ]);
    expect(store.effective().map((i) => i.itemId)).toContain(other.item_id);
    expect(store.effective().map((i) => i.itemId)).not.toContain(correction.replaces);
    expect(store.unconfirmedSupersessions()).toHaveLength(1);
  });

  it("a supersession the signed correction confirms is not reported", () => {
    const store = new ItemStore();
    for (const i of exampleItems()) store.add(i, { status: "verified" });
    const correction = exampleItems().find((i) => typeof i.replaces === "string");
    if (!correction) throw new Error("no correction");
    store.addSupersessions([
      { item_id: correction.replaces as string, replaced_by: correction.item_id as string },
    ]);
    expect(store.unconfirmedSupersessions()).toEqual([]);
  });

  it("keeps the newest 1000 that no correction confirms, and every confirmed one", () => {
    const store = new ItemStore();
    for (const i of exampleItems()) store.add(i, { status: "verified" });
    const correction = exampleItems().find((i) => typeof i.replaces === "string");
    const confirmed = {
      item_id: correction?.replaces as string,
      replaced_by: correction?.item_id as string,
    };
    // Any number of replacements of one real id too.
    const batch = (n: number) =>
      Array.from({ length: 700 }, (_, i) => ({
        item_id: confirmed.item_id,
        replaced_by: `made-up:${n}:${i}`,
      }));
    store.addSupersessions([confirmed]);
    for (let n = 0; n < 4; n++) store.addSupersessions(batch(n));
    const newest = [...batch(2), ...batch(3)].slice(-1000);
    expect(store.unconfirmedSupersessions()).toEqual(newest);
    expect(store.toJSON().supersessions).toEqual([confirmed, ...newest]);
    // A state saved with more than that is cut when it is loaded.
    const grown = { ...store.toJSON(), supersessions: [0, 1, 2, 3].flatMap(batch) };
    expect(ItemStore.fromJSON(grown).unconfirmedSupersessions()).toEqual(newest);
  });
});

describe("verifyArchive checks the document and every archived item", () => {
  it("an archive document for another feed or date fails every binding, and syncFeed verifies nothing", async () => {
    for (const change of [
      (x: JsonObject) => {
        x.feed_id = "other-feed";
      },
      (x: JsonObject) => {
        x.as_of = "2026-12-31T00:00:00Z";
      },
    ]) {
      const { publisher, discovery, feed } = await setup();
      change(publisher.model.archive);
      const a = await verifyArchive(feed, "2027-01-01T00:00:00Z", {
        discovery,
        fetch: publisher.fetch,
        bind: exampleItems(),
      });
      expect(a.ok).toBe(false);
      expect(a.problems.length).toBeGreaterThan(0);
      expect(
        a.bindings.every((x) => !x.ok && x.problems.some((p) => p.startsWith("archive:"))),
      ).toBe(true);
      const store = new ItemStore();
      const run = await syncFeed({ discovery, feed, store, state: null, fetch: publisher.fetch });
      expect(run.items.every((i) => i.archiveProblems.length > 0)).toBe(true);
      expect(store.effective()).toEqual([]);
      // Re-verification applies the same check: held unverified copies stay unverified.
      const again = await syncFeed({
        discovery,
        feed,
        store,
        state: run.state,
        fetch: publisher.fetch,
      });
      expect(again.upgraded).toEqual([]);
      expect(store.pending()).toHaveLength(8);
    }
  });

  it("an archive relabeled for another feed fails the archived items' feed checks, with no bind", async () => {
    const { publisher, discovery, feed } = await setup();
    publisher.model.archive.feed_id = "other-feed";
    const other = { ...feed, feed_id: "other-feed" };
    const a = await verifyArchive(other, "2027-01-01T00:00:00Z", {
      discovery,
      fetch: publisher.fetch,
    });
    expect(a.problems).toEqual([]);
    expect(a.ok).toBe(false);
    expect(a.snapshots.every((s) => !s.ok)).toBe(true);
    expect(a.snapshots[0]?.problems.join()).toMatch(/other-feed/);
    // The root commits to items that are not this feed's: a problem of the snapshot itself.
    expect(a.snapshots[0]?.snapshotProblems).toContainEqual(
      expect.stringMatching(/ has feed_id example-equity, not other-feed$/),
    );
  });

  it("names every entry of the date the archive lacks, also when a log lists very many", async () => {
    const { publisher, discovery, feed } = await setup();
    const { log } = await verifyLog(feed, { discovery, fetch: publisher.fetch });
    const [entry] = log?.entries ?? [];
    if (!log || !entry) throw new Error("no log entry");
    const madeUp = Array.from({ length: 200_000 }, (_, i) => ({ ...entry, contract_id: `x${i}` }));
    const a = await verifyArchive(feed, "2027-01-01T00:00:00Z", {
      discovery,
      fetch: publisher.fetch,
      log: Object.create(log, { entries: { value: [...log.entries, ...madeUp] } }),
    });
    expect(a.ok).toBe(false);
    expect(a.problems).toHaveLength(madeUp.length);
  });

  it("an archived item whose methodology does not resolve fails its snapshot", async () => {
    const { publisher, discovery, feed } = await setup();
    publisher.model.methodology = {
      ...(publisher.model.methodology as JsonObject),
      description: "edited",
    };
    const a = await verifyArchive(feed, "2027-01-01T00:00:00Z", {
      discovery,
      fetch: publisher.fetch,
    });
    expect(a.ok).toBe(false);
    expect(a.snapshots[0]?.problems.join()).toMatch(/methodology/);
  });
});
