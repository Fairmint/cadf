/**
 * What a consumer refuses from a publisher (or anyone on the path) that is
 * broken or hostile: malformed discovery and pages, URLs it must not fetch,
 * re-encoded signatures, and servers that never answer.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ConsumerError,
  discover,
  type FetchLike,
  followFeed,
  ItemStore,
  initialPollState,
  type JsonObject,
  MethodologyCache,
  pollFeed,
  type SyncedItem,
  selectFeed,
  syncFeed,
  verifyItem,
} from "../../src/consumer/index.js";
import { canonicalize, type JsonValue } from "../../src/core/canonical-json.js";
import { itemLeafHash } from "../../src/core/item.js";
import type { CadfItem } from "../../src/core/types.js";
import { BASE, copy, example, exampleItems, fakePublisher } from "./publisher.js";

const FEED_PATH = "/example-equity/feed.json";
const DISCOVERY_PATH = "/.well-known/canton-asset-feed.json";

function page(over: Record<string, JsonValue>): string {
  return canonicalize({
    spec_version: "0.6",
    feed_id: "example-equity",
    publisher: example("feed.json").publisher as JsonValue,
    network: "devnet",
    generated_at: "2027-01-01T00:32:00Z",
    next: "i1",
    has_more: false,
    items: [],
    ...over,
  });
}

async function setup() {
  const publisher = fakePublisher();
  const discovery = await discover(BASE, { fetch: publisher.fetch });
  return { publisher, discovery, feed: selectFeed(discovery) };
}

describe("a hostile discovery document", () => {
  it("is refused when it lists a feed or a key twice", async () => {
    const publisher = fakePublisher();
    const d = copy(publisher.model.discovery);
    const feeds = d.feeds as JsonObject[];
    publisher.model.raw.set(DISCOVERY_PATH, canonicalize({ ...d, feeds: [...feeds, ...feeds] }));
    await expect(discover(BASE, { fetch: publisher.fetch })).rejects.toThrow(/listed twice/);
    const keys = d.signing_keys as JsonObject[];
    publisher.model.raw.set(
      DISCOVERY_PATH,
      canonicalize({ ...d, signing_keys: [...keys, ...keys] }),
    );
    await expect(discover(BASE, { fetch: publisher.fetch })).rejects.toThrow(/key .* listed twice/);
  });

  it("an unreachable host and a 304 to an unconditional request are ConsumerErrors", async () => {
    const down: FetchLike = async () => {
      throw new Error("net down");
    };
    await expect(discover(BASE, { fetch: down })).rejects.toThrow(ConsumerError);
    await expect(discover(BASE, { fetch: down })).rejects.toThrow(
      `could not reach ${BASE}${DISCOVERY_PATH}: net down`,
    );
    const notModified: FetchLike = async () => ({
      status: 304,
      headers: { get: () => null },
      text: async () => "",
    });
    await expect(discover(BASE, { fetch: notModified })).rejects.toThrow(
      /answered 304 to an unconditional request/,
    );
  });
});

describe("a hostile feed page", () => {
  it("keeps an entry that is not an object: it fails alone and the page syncs", async () => {
    const { publisher, discovery, feed } = await setup();
    publisher.model.raw.set(FEED_PATH, page({ items: ["x", null] }));
    const poll = await pollFeed(feed, null, { fetch: publisher.fetch, discovery });
    expect(poll.items).toEqual(["x", null]);
    expect(poll.state.cursor).toBe("i1");
  });

  it("reads a page of very many entries", async () => {
    const { publisher, discovery, feed } = await setup();
    const items = Array.from({ length: 200_000 }, (_, i) => `x:${i}`);
    publisher.model.raw.set(FEED_PATH, page({ items }));
    const poll = await pollFeed(feed, null, { fetch: publisher.fetch, discovery });
    expect(poll.items).toHaveLength(items.length);
  });

  it("is refused when its entries are too many and too small to be items", async () => {
    const { publisher, discovery, feed } = await setup();
    const poll = () => pollFeed(feed, null, { fetch: publisher.fetch, discovery });
    const pageOf = (n: number) =>
      page({ items: [] }).replace('"items":[]', `"items":[${"{},".repeat(n - 1)}{}]`);
    publisher.model.raw.set(FEED_PATH, pageOf(300_000));
    await expect(poll()).rejects.toThrow(/has 300000 entries, more than a page of its size/);
    // Refused while it is parsed: each empty value takes far more memory than its text.
    publisher.model.raw.set(FEED_PATH, pageOf(2_200_000));
    await expect(poll()).rejects.toThrow(/more than 2097152 values/);
  });

  it("stops a poll that holds very much, for the next to go on", async () => {
    const { publisher, discovery, feed } = await setup();
    let pages = 0;
    const items = Array.from({ length: 50_000 }, () => "x");
    const fetch: FetchLike = async (url, init) => {
      if (new URL(url).pathname !== FEED_PATH) return publisher.fetch(url, init);
      const text = page({ items, next: `c${++pages}`, has_more: true });
      return { status: 200, headers: { get: () => null }, text: async () => text };
    };
    const first = await pollFeed(feed, null, { fetch, discovery });
    expect(first).toMatchObject({ complete: false, pages: 3, state: { cursor: "c3" } });
    expect(first.items).toHaveLength(150_000);
    expect((await pollFeed(feed, first.state, { fetch, discovery })).state.cursor).toBe("c6");
  });

  it("syncs the rest of a page with an entry that is not an object, and records the head", async () => {
    const inner = fakePublisher();
    // The first page serves `null` before its items; ETags stay the publisher's.
    const fetch: FetchLike = async (url, init) => {
      const res = await inner.fetch(url, init);
      const u = new URL(url);
      const first = (u.searchParams.get("since") ?? "start") === "start";
      if (u.pathname !== FEED_PATH || !first || res.status !== 200) return res;
      const body = JSON.parse(await res.text()) as { items: JsonValue[] };
      body.items = [null, ...body.items];
      const text = canonicalize(body);
      return { status: 200, headers: res.headers, text: async () => text };
    };
    const discovery = await discover(BASE, { fetch });
    const store = new ItemStore();
    const result = await syncFeed({
      discovery,
      feed: selectFeed(discovery),
      store,
      state: null,
      fetch,
    });
    const [bad, ...rest] = result.items;
    expect(bad?.raw).toBeNull();
    expect(bad?.status).toBe("rejected");
    expect(bad?.added.outcome).toBe("invalid");
    expect(bad?.problems.join("\n")).toMatch(/^schema: /m);
    expect(rest.length).toBe(exampleItems().length);
    expect(rest.every((i) => i.status === "verified")).toBe(true);
    expect(result.heads.map((h) => h.size)).toEqual(["2"]);
  });

  for (const [name, over, pattern] of [
    ["next that is not a cursor", { next: "x y" }, /schema: \$\.next does not match/],
    [
      "has_more that is not a boolean",
      { has_more: "yes" },
      /schema: \$\.has_more expected boolean/,
    ],
    ["an empty page that says has_more", { has_more: true }, /empty page says has_more/],
  ] as [string, Record<string, JsonValue>, RegExp][]) {
    it(`is refused: ${name}`, async () => {
      const { publisher, discovery, feed } = await setup();
      publisher.model.raw.set(FEED_PATH, page(over));
      await expect(pollFeed(feed, null, { fetch: publisher.fetch, discovery })).rejects.toThrow(
        pattern,
      );
    });
  }

  for (const [name, over] of [
    ["another network", { network: "mainnet" }],
    [
      "another publisher",
      {
        publisher: {
          ...(example("feed.json").publisher as JsonObject),
          party_id: "someone-else::1220",
        },
      },
    ],
  ] as [string, Record<string, JsonValue>][]) {
    it(`a page of ${name} fails the sync: no head recorded, no item verified`, async () => {
      const items = exampleItems();
      const served = (o: Record<string, JsonValue>) =>
        page({ next: `i${items.length}`, items: items as JsonValue[], ...o });
      // The same page with discovery's envelope records the head and verifies every item.
      const control = fakePublisher();
      control.model.raw.set(FEED_PATH, served({}));
      const ok = followFeed(BASE, { fetch: control.fetch });
      await ok.sync();
      expect(ok.toJSON().heads).not.toEqual([]);
      expect(ok.items()).not.toEqual([]);

      const publisher = fakePublisher();
      publisher.model.raw.set(FEED_PATH, served(over));
      const feed = followFeed(BASE, { fetch: publisher.fetch });
      await expect(feed.sync()).rejects.toThrow(ConsumerError);
      expect(feed.toJSON().heads).toEqual([]);
      expect(feed.items()).toEqual([]);
      expect(feed.store.pending()).toEqual([]);
    });
  }

  it("a stored cursor that is not a cursor is refused before any request", async () => {
    const { publisher, discovery, feed } = await setup();
    const before = publisher.log.length;
    await expect(
      pollFeed(
        feed,
        { ...initialPollState(), cursor: "not a cursor" },
        { fetch: publisher.fetch, discovery },
      ),
    ).rejects.toThrow(/stored cursor is not a cursor/);
    expect(publisher.log.length).toBe(before);
  });

  it("a refused page adds nothing to the store", async () => {
    const { publisher, discovery, feed } = await setup();
    publisher.model.raw.set(
      FEED_PATH,
      page({ items: [exampleItems()[0] as JsonObject], next: "x y" }),
    );
    const store = new ItemStore();
    await expect(
      syncFeed({ discovery, feed, store, state: null, fetch: publisher.fetch }),
    ).rejects.toThrow(ConsumerError);
    expect(store.size).toBe(0);
  });
});

describe("items that do not verify", () => {
  it("an item that does not parse is rejected and causes no archive fetch", async () => {
    const { publisher, discovery, feed } = await setup();
    publisher.model.items = [{ item_id: "example-equity:nothing:all:2027-01-01T00:00:00Z" }];
    const store = new ItemStore();
    const run = await syncFeed({ discovery, feed, store, state: null, fetch: publisher.fetch });
    expect(run.items[0]?.status).toBe("rejected");
    expect(run.items[0]?.problems[0]).toMatch(/^schema: /);
    expect(run.archives).toEqual([]);
    expect(publisher.log.some((l) => l.includes("/archive/"))).toBe(false);
  });

  it("checkArchive: false fetches no archive", async () => {
    const { publisher, discovery, feed } = await setup();
    const store = new ItemStore();
    const run = await syncFeed({
      discovery,
      feed,
      store,
      state: null,
      fetch: publisher.fetch,
      checkArchive: false,
    });
    expect(run.archives).toEqual([]);
    expect(run.items.every((i) => !i.archiveChecked)).toBe(true);
    expect(publisher.log.some((l) => l.includes("/archive/"))).toBe(false);
    expect(store.effective()).toHaveLength(7);
  });

  it("a methodology URL is fetched only for an item whose signature passed", async () => {
    const { publisher, discovery, feed } = await setup();
    const requested: string[] = [];
    const recording: FetchLike = (url, init) => {
      requested.push(url);
      return publisher.fetch(url, init);
    };
    const forged = exampleItems().map((raw, i) => ({
      ...raw,
      evidence: {
        ...(raw.evidence as JsonObject),
        methodology: `http://169.254.169.254/latest/meta-data/${i}`,
      },
    }));
    const context = { discovery, feed, methodologies: new MethodologyCache({ fetch: recording }) };
    for (const raw of forged) {
      const v = await verifyItem(raw, context);
      expect(v.checks.signature.status).toBe("fail");
      expect(v.checks.methodology.problems).toEqual(["not checked: the signature failed"]);
      expect(v.retryable).toBe(false);
    }
    expect(requested).toEqual([]);
  });

  it("a signature re-encoded with non-zero padding bits fails", async () => {
    const { discovery, feed } = await setup();
    const raw = exampleItems()[0] as JsonObject;
    const signature = raw.signature as JsonObject;
    const sig = signature.sig as string;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const last = alphabet.indexOf(sig.slice(-3, -2));
    const reencoded = `${sig.slice(0, -3)}${alphabet[last ^ 1]}==`;
    // The same 64 bytes to a lenient decoder, a different string to the item.
    expect(Buffer.from(reencoded, "base64")).toEqual(Buffer.from(sig, "base64"));
    const context = {
      discovery,
      feed,
      methodologies: new MethodologyCache({ fetch: fakePublisher().fetch }),
    };
    const v = await verifyItem({ ...raw, signature: { ...signature, sig: reencoded } }, context);
    expect(v.checks.signature.status).toBe("fail");
    expect(v.retryable).toBe(false);
  });

  it("an item signed with a key discovery does not list yet stays pending, to check again", async () => {
    const { publisher, discovery, feed } = await setup();
    const noKeys = { ...discovery, keys: new Map() };
    const store = new ItemStore();
    const first = await syncFeed({
      discovery: noKeys,
      feed,
      store,
      state: null,
      fetch: publisher.fetch,
    });
    expect(first.items.every((i) => i.status === "pending" && i.verification.retryable)).toBe(true);
    expect(store.effective()).toEqual([]);
    const later = await syncFeed({
      discovery,
      feed,
      store,
      state: first.state,
      fetch: publisher.fetch,
    });
    expect(later.newlyEffective).toHaveLength(7);
  });
});

describe("forged copies under a key id nobody published", () => {
  /** An item under a made-up key id with a one-leaf tree: no signature, but nothing else fails. */
  function forge(base: JsonObject, year: number): JsonObject {
    const asOf = `${year}-01-01T00:00:00Z`;
    const x = copy(base);
    x.as_of = asOf;
    const release = x.release as JsonObject;
    release.value_as_of = asOf;
    x.item_id = (x.item_id as string).replace(/\d{4}-\d{2}-\d{2}T[\d:]+Z$/, asOf);
    (x.signature as JsonObject).key_id = `nope-${year}`;
    const anchor = (x.evidence as JsonObject).anchor as JsonObject;
    Object.assign(anchor, { tree_size: "1", leaf_index: "0", inclusion_path: [] });
    anchor.merkle_root = itemLeafHash(x as unknown as CadfItem, anchor.leaf_salt as string);
    return x;
  }

  it("cost no archive fetch once held, and are rejected a week after they were first held", async () => {
    const { publisher, discovery, feed } = await setup();
    const [head] = exampleItems();
    if (!head) throw new Error("no items");
    publisher.model.items = [...exampleItems(), forge(head, 2010), forge(head, 2011)];
    const store = new ItemStore();
    const first = await syncFeed({ discovery, feed, store, state: null, fetch: publisher.fetch });
    expect(first.items.slice(-2).map((i) => i.status)).toEqual(["pending", "pending"]);
    expect(first.items.every((i) => i.archiveChecked)).toBe(true);

    publisher.log.length = 0;
    const rechecked: SyncedItem[] = [];
    const next = await syncFeed({
      discovery,
      feed,
      store,
      state: first.state,
      fetch: publisher.fetch,
      onEvent: (e) => {
        if (e.type === "stored" && e.recheck) rechecked.push(e.item);
      },
    });
    expect(publisher.log.filter((l) => l.includes("/archive/"))).toEqual([]);
    expect(next.items).toEqual([]);
    // Skipped, not clean: empty archiveProblems must not read as a passed archive check.
    expect(rechecked.map((i) => [i.archiveChecked, i.archiveProblems.length])).toEqual([
      [false, 0],
      [false, 0],
    ]);
    expect(store.pending()).toHaveLength(2);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
      await syncFeed({ discovery, feed, store, state: next.state, fetch: publisher.fetch });
    } finally {
      vi.useRealTimers();
    }
    expect(store.pending()).toEqual([]);
    expect(store.rejected()).toHaveLength(2);
    expect(store.effective()).toHaveLength(7);
  });
});

describe("a server that does not answer", () => {
  const hang: FetchLike = () => new Promise(() => {});

  it("times out each request, even with a fetch that ignores the signal", async () => {
    const started = Date.now();
    await expect(discover(BASE, { fetch: hang, timeoutMs: 50 })).rejects.toThrow(
      /no answer within 50 ms/,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("takes Infinity as no deadline and refuses a deadline that is not positive", async () => {
    const publisher = fakePublisher();
    const slow: FetchLike = async (url, init) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return publisher.fetch(url, init);
    };
    // A timer past 2^31 - 1 ms would fire at once.
    for (const timeoutMs of [Number.POSITIVE_INFINITY, 2 ** 31])
      await expect(discover(BASE, { fetch: slow, timeoutMs })).resolves.toBeDefined();
    for (const timeoutMs of [0, -1, Number.NaN])
      await expect(discover(BASE, { fetch: slow, timeoutMs })).rejects.toThrow(TypeError);
  });

  it("passes an abort signal to fetch, and stops when the caller aborts", async () => {
    const signals: AbortSignal[] = [];
    const listening: FetchLike = (_url, init) =>
      new Promise((_, reject) => {
        if (init.signal) signals.push(init.signal);
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const controller = new AbortController();
    const pending = discover(BASE, { fetch: listening, signal: controller.signal });
    controller.abort(new Error("unmounted"));
    await expect(pending).rejects.toThrow(/aborted: unmounted/);
    expect(signals[0]?.aborted).toBe(true);
    await expect(discover(BASE, { fetch: listening, signal: controller.signal })).rejects.toThrow(
      ConsumerError,
    );
  });

  it("an aborted sync stores nothing", async () => {
    const { publisher, discovery, feed } = await setup();
    const controller = new AbortController();
    const abortOnArchive: FetchLike = (url, init) => {
      if (url.includes("/archive/")) controller.abort(new Error("stop"));
      return publisher.fetch(url, init);
    };
    const store = new ItemStore();
    await expect(
      syncFeed({
        discovery,
        feed,
        store,
        state: null,
        fetch: abortOnArchive,
        signal: controller.signal,
      }),
    ).rejects.toThrow(ConsumerError);
    expect(store.size).toBe(0);
  });
});
