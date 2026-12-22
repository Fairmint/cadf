/**
 * The keys a reader accepted items under (SPEC 7: a key id names one key). A
 * host that controls discovery for a while signs a correction with a key of
 * its own, broken so that it is refused for good. The reader must not take
 * that for the publisher's own mistake and forget the correction.
 */
import { describe, expect, it } from "vitest";
import {
  ConsumerError,
  discover,
  type FollowState,
  followFeed,
  ItemStore,
  type SigningKey,
  selectFeed,
  syncFeed,
  UNKNOWN_KEY_GRACE_MS,
} from "../../src/consumer/index.js";
import {
  type CadfItem,
  ed25519PublicKeyFromSeed,
  ed25519SeedSigner,
  mlDsa65PublicKeyFromSeed,
  mlDsa65SeedSigner,
  signItem,
} from "../../src/core/index.js";
import { runThrough } from "../../src/publisher/index.js";
import { activeKeyFor, createFeedHandler } from "../../src/server/index.js";
import { createTestFeed, type TestFeed } from "../../src/testing/index.js";
import { hostOf } from "../helpers/host.js";
import { BASE_PATH, BASE_URL, publishedFeed } from "../server/fixture.js";

const METRIC = "example.com/companies_onboarded_count";
const START = "2026-12-31";
const HOST_SEED = new Uint8Array(32).fill(99);
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const saved = (feed: { toJSON(): FollowState }): FollowState =>
  JSON.parse(JSON.stringify(feed.toJSON()));
const countOf = (feed: { items(): CadfItem[] }) =>
  feed.items().find((i) => i.metric === METRIC && i.as_of.startsWith(START))?.value;

interface Snapshot {
  signing_key_id: string;
  declaration: { record_time: string };
  items: CadfItem[];
}

/**
 * A host that serves the correction signed with its own key under
 * `keyId`, broken by a record time before its release, and lists that key: in
 * place of the publisher's when the id is the publisher's, else beside it.
 */
async function lyingHost(test: TestFeed, keyId?: string, isBroken = true) {
  const item = test.items().find((i) => i.item_id.endsWith(":r2"));
  if (!item?.signature || !item.evidence.anchor) throw new Error("expected a served item");
  const id = keyId ?? item.signature.key_id;
  const record_time = isBroken ? "2027-01-01T12:00:00Z" : item.evidence.anchor.record_time;
  const { signature: _, ...rest } = structuredClone(item);
  Object.assign(rest.evidence.anchor ?? {}, { record_time });
  const copy = await signItem(rest, ed25519SeedSigner(id, HOST_SEED));
  return (_path: string, doc: Record<string, unknown>) => {
    const keys = doc.signing_keys as SigningKey[] | undefined;
    if (keys) {
      const public_key = base64(ed25519PublicKeyFromSeed(HOST_SEED));
      const own = keys.find((k) => k.key_id === id);
      if (own) own.public_key = public_key;
      else keys.push({ ...(keys[0] as SigningKey), key_id: id, public_key });
    }
    const change = (i: CadfItem) => i.item_id === item.item_id && Object.assign(i, copy);
    for (const i of (doc.items as CadfItem[] | undefined) ?? []) change(i);
    for (const s of (doc.snapshots as Snapshot[] | undefined) ?? [])
      if (s.items.some(change)) {
        s.signing_key_id = id;
        s.declaration.record_time = record_time;
      }
  };
}

/** A reader of two days, and a correction of the first that it has not read. */
async function readerAndCorrection() {
  const test = await createTestFeed({ days: 2 });
  const host = hostOf(test);
  const feed = followFeed(host.baseUrl, { fetch: host.fetch });
  expect((await feed.sync()).ok).toBe(true);
  await test.correct(START, METRIC, "99");
  return { test, host, feed };
}

describe("a host that lists its own key", () => {
  it("under the publisher's key id is refused, and the correction is applied after", async () => {
    const { test, host, feed } = await readerAndCorrection();
    const before = saved(feed);
    expect(before.store.keys).toMatchObject([{ feed_id: test.feedId, alg: "ed25519" }]);
    host.edit = await lyingHost(test);
    host.log.length = 0;
    await expect(feed.sync()).rejects.toThrow(ConsumerError);
    await expect(feed.sync()).rejects.toThrow(/lists another key under .* a rotation uses a new/);
    // Refused before any page was read, with nothing changed.
    expect(host.log.filter((path) => !path.includes("/.well-known/"))).toEqual([]);
    expect(saved(feed)).toEqual(before);
    host.edit = () => {};
    expect(await feed.sync()).toMatchObject({ ok: true, rejected: 0 });
    expect(countOf(feed)).toBe("99");
  });

  it("is refused by syncFeed too, from the store alone", async () => {
    const { test, host, feed } = await readerAndCorrection();
    const { store: state, poll, heads } = saved(feed);
    host.edit = await lyingHost(test);
    const discovery = await discover(host.baseUrl, { fetch: host.fetch });
    const store = ItemStore.fromJSON(state);
    const options = { discovery, feed: selectFeed(discovery), store, state: poll, heads };
    await expect(syncFeed({ ...options, fetch: host.fetch })).rejects.toThrow(/another key/);
    expect(JSON.parse(JSON.stringify(store.toJSON()))).toEqual(state);
  });

  it("with another algorithm under the id is refused", async () => {
    const { host, feed } = await readerAndCorrection();
    host.edit = (_path, doc) => {
      const public_key = base64(mlDsa65PublicKeyFromSeed(HOST_SEED));
      for (const key of (doc.signing_keys ?? []) as SigningKey[])
        Object.assign(key, { alg: "ml-dsa-65", public_key });
    };
    await expect(feed.sync()).rejects.toThrow(/another key/);
  });

  for (const [how, keyId, prepare] of [
    ["to a state saved before keys were recorded", undefined, true],
    ["under a new key id", "hosts-own-key", false],
  ] as [string, string | undefined, boolean][])
    it(`${how} settles nothing: the correction is applied after`, async () => {
      const { test, host, feed: first } = await readerAndCorrection();
      const { keys: _, ...store } = saved(first).store;
      const state = prepare ? { ...saved(first), store } : saved(first);
      const feed = followFeed(host.baseUrl, { fetch: host.fetch, state });
      host.edit = await lyingHost(test, keyId);
      const lied = await feed.sync();
      expect(lied).toMatchObject({ ok: false, rejected: 1 });
      expect(lied.blocked.join("\n")).toContain("no item was accepted under its signing key");
      expect(feed.toJSON().poll?.unresolved).toEqual(["2"]);
      host.edit = () => {};
      expect(await feed.sync()).toMatchObject({ ok: true, blocked: [] });
      expect(countOf(feed)).toBe("99");
      // The publisher's key is recorded, and never the host's.
      expect(saved(feed).store.keys).toEqual(saved(first).store.keys);
    });

  it("signing valid items for two syncs is not remembered by a state without keys", async () => {
    const { test, host, feed: first } = await readerAndCorrection();
    const { keys, ...store } = saved(first).store;
    const state = { ...saved(first), store };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, state });
    host.edit = await lyingHost(test, undefined, false);
    for (let i = 0; i < 2; i++) {
      await feed.sync();
      expect(feed.store.keys()).toEqual([]);
    }
    host.edit = () => {};
    expect((await feed.sync()).ok).toBe(true);
    expect(feed.store.keys()).toEqual(keys);
  });

  it("settles a broken copy a week after it was held, for a key that signed nothing else", async () => {
    const { test, host, feed: first } = await readerAndCorrection();
    host.edit = await lyingHost(test, "new-key");
    for (let i = 0; i < 2; i++) expect(await first.sync()).toMatchObject({ ok: false });
    const { store, ...rest } = saved(first);
    const since = new Date(Date.now() - UNKNOWN_KEY_GRACE_MS - 1000).toISOString();
    const items = store.items.map((i) => (i.status === "rejected" ? { ...i, since } : i));
    const state = { ...rest, store: { ...store, items } };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, state });
    expect(await feed.sync()).toMatchObject({ ok: true, blocked: [], rejected: 1 });
  });

  it("settles a broken copy of a key items were accepted under, as the publisher's own", async () => {
    const { test, host, feed: first } = await readerAndCorrection();
    host.edit = await lyingHost(test, "new-key");
    const own = (await discover(host.baseUrl, { fetch: host.fetch })).keys.get("new-key");
    if (!own) throw new Error("the host lists its key");
    const state = saved(first);
    const { key_id, alg, public_key } = own;
    const keys = [...(state.store.keys ?? []), { feed_id: test.feedId, key_id, alg, public_key }];
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, state });
    expect(await feed.sync()).toMatchObject({ ok: false, rejected: 1 });
    const after = { ...saved(feed), store: { ...saved(feed).store, keys } };
    const next = followFeed(host.baseUrl, { fetch: host.fetch, state: after });
    expect(await next.sync()).toMatchObject({ ok: true, blocked: [], rejected: 1 });
    expect(next.toJSON().poll?.unresolved).toBeUndefined();
  });

  it("may change a key's validity and status, which a publisher does when it retires one", async () => {
    const { host, feed } = await readerAndCorrection();
    host.edit = (_path, doc) => {
      for (const key of (doc.signing_keys ?? []) as SigningKey[])
        Object.assign(key, { status: "retired", valid_until: "2030-01-01T00:00:00Z" });
    };
    expect((await feed.sync()).ok).toBe(true);
    expect(countOf(feed)).toBe("99");
  });
});

describe("an honest rotation", () => {
  const seed = new Uint8Array(32).fill(13);

  /** Two days under the first key, then a third under a new one, with or without the first listed. */
  async function rotating() {
    const feed = await publishedFeed();
    const old = await feed.context.activeKey();
    if (!old) throw new Error("the fixture has an active key");
    let handler = createFeedHandler(feed.context, { basePath: BASE_PATH });
    const reader = followFeed(BASE_URL, {
      fetch: (url, init) => handler(new Request(url, init as RequestInit)),
    });
    const rotate = async (keepOld: boolean) => {
      const active = activeKeyFor(
        feed.methodology.feed_id,
        mlDsa65PublicKeyFromSeed(seed),
        "ml-dsa-65",
      );
      feed.ctx.adapters.signer = mlDsa65SeedSigner(active.keyId, seed);
      (feed.ctx.adapters.clock as unknown as { advance(ms: number): void }).advance(86_400_000);
      await runThrough(feed.ctx, "2027-01-03");
      const retired: SigningKey = {
        key_id: old.keyId,
        alg: old.alg,
        public_key: old.publicKey,
        status: "retired",
        valid_from: "2026-11-01T00:00:00Z",
        valid_until: "2027-01-03T12:00:00Z",
      };
      const config = { ...feed.context.config, configuredKeys: keepOld ? [retired] : [] };
      handler = createFeedHandler(
        { ...feed.context, config, activeKey: async () => active },
        { basePath: BASE_PATH },
      );
      return active;
    };
    return { reader, rotate, old };
  }

  for (const keepOld of [true, false])
    it(`goes on, the old key ${keepOld ? "retired" : "dropped from discovery"}`, async () => {
      const { reader, rotate, old } = await rotating();
      expect((await reader.sync()).ok).toBe(true);
      const held = reader.items().length;
      const active = await rotate(keepOld);
      const result = await reader.sync();
      expect(result, result.blocked.join("\n")).toMatchObject({ ok: true, rejected: 0 });
      expect(reader.items().length).toBeGreaterThan(held);
      expect(reader.store.keys().map((k) => k.key_id)).toEqual([old.keyId, active.keyId]);
    });
});
