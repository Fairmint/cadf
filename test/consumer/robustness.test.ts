/**
 * The consumer against a host that fails, races a publication, hides items,
 * freezes, or serves without end: what is retried, what is held back and
 * said, and what is accepted anyway.
 */
import { describe, expect, it } from "vitest";
import {
  type ConsumerError,
  discover,
  type FetchLike,
  type FollowEvent,
  followFeed,
  ItemStore,
  pollFeed,
  selectFeed,
  syncFeed,
  verifyLog,
} from "../../src/consumer/index.js";
import { createTestFeed } from "../../src/testing/index.js";
import { EXAMPLE_ASSET } from "../helpers/feed.js";
import { hideItems, hostOf, ledgerOf, logOf } from "../helpers/host.js";

const METRIC = "example.com/issuers_count";
const START = "2027-01-01T00:00:00Z";

/** Sleeps that take no time and are recorded. */
function noSleep() {
  const slept: number[] = [];
  return {
    slept,
    sleep: async (ms: number) => {
      slept.push(ms);
    },
  };
}

async function rejection(promise: Promise<unknown>): Promise<ConsumerError> {
  try {
    await promise;
  } catch (e) {
    return e as ConsumerError;
  }
  throw new Error("it did not reject");
}

describe("retries", () => {
  it("tries a request again after 503, 429 and a lost connection, and only those", async () => {
    const host = hostOf(await createTestFeed({ snapshots: 1 }));
    const { slept, sleep } = noSleep();
    let failures = 0;
    host.answer = (path) => {
      if (!path.includes("/archive/") || failures === 2) return undefined;
      failures++;
      if (failures === 1) throw new TypeError("fetch failed");
      return new Response("busy", { status: 503 });
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, sleep });
    const result = await feed.sync();
    expect(result.ok).toBe(true);
    expect(feed.latest().length).toBeGreaterThan(0);
    expect(slept).toHaveLength(2);
    // Half to all of 500 ms, then of 1000 ms.
    expect(slept[0]).toBeGreaterThanOrEqual(250);
    expect(slept[0]).toBeLessThanOrEqual(500);
    expect(slept[1]).toBeGreaterThanOrEqual(500);
    expect(slept[1]).toBeLessThanOrEqual(1000);
    // A 500 or a 404 is an answer.
    host.log.length = 0;
    host.answer = () => new Response("", { status: 500 });
    expect((await rejection(discover(host.baseUrl, { fetch: host.fetch, sleep }))).status).toBe(
      500,
    );
    expect(host.log).toHaveLength(1);
  });

  it("waits as long as Retry-After says, and reports one past the limit instead of waiting", async () => {
    const host = hostOf(await createTestFeed({ snapshots: 0 }));
    const { slept, sleep } = noSleep();
    let left = 1;
    let after = "7";
    host.answer = () =>
      left-- > 0 ? new Response("", { status: 429, headers: { "retry-after": after } }) : undefined;
    await discover(host.baseUrl, { fetch: host.fetch, sleep });
    expect(slept).toEqual([7000]);
    left = 100;
    after = "3600";
    const error = await rejection(discover(host.baseUrl, { fetch: host.fetch, sleep }));
    expect(error).toMatchObject({ status: 429, retryAfterMs: 3_600_000 });
    expect(slept).toHaveLength(1);
    // Retries used up: the last answer stands.
    after = "1";
    host.log.length = 0;
    const last = await rejection(discover(host.baseUrl, { fetch: host.fetch, sleep, retries: 3 }));
    expect(last).toMatchObject({ status: 429, retryAfterMs: 1000 });
    expect(host.log).toHaveLength(4);
  });

  it("stops waiting when the signal aborts, and never retries what onEvent threw", async () => {
    const host = hostOf(await createTestFeed({ snapshots: 1 }));
    host.answer = () => new Response("", { status: 503 });
    const stop = new AbortController();
    const waiting = discover(host.baseUrl, {
      fetch: host.fetch,
      signal: stop.signal,
      sleep: () => {
        stop.abort(new Error("enough"));
        return new Promise(() => {});
      },
    });
    expect((await rejection(waiting)).message).toBe("aborted: enough");
    expect(host.log).toHaveLength(1);

    host.answer = () => undefined;
    host.log.length = 0;
    const { slept, sleep } = noSleep();
    const feed = followFeed(host.baseUrl, {
      fetch: host.fetch,
      sleep,
      onEvent: (e) => {
        if (e.type === "response") throw new Error("display crashed");
      },
    });
    const error = await rejection(feed.sync());
    expect(error.message).toContain("onEvent threw: display crashed");
    expect(slept).toEqual([]);
    expect(host.log).toHaveLength(1);
  });

  it("names the cause of a failed request", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
      code: "ECONNREFUSED",
    });
    const fetch: FetchLike = async () => {
      throw new TypeError("fetch failed", { cause });
    };
    const error = await rejection(discover("https://x.example", { fetch, retries: 0 }));
    expect(error.message).toBe(
      "could not reach https://x.example/.well-known/canton-asset-feed.json: fetch failed (ECONNREFUSED)",
    );
    expect((error.cause as Error).cause).toBe(cause);
  });

  it("refuses limits no request can be made with", async () => {
    const fetch: FetchLike = async () => new Response("{}");
    for (const bad of [
      { retries: -1 },
      { retries: 1.5 },
      { maxRetryDelayMs: -1 },
      { maxBodyBytes: 0 },
    ])
      await expect(discover("https://x.example", { fetch, ...bad })).rejects.toThrow(TypeError);
  });
});

describe("bodies", () => {
  it("stops reading a body at maxBodyBytes, and does not ask again", async () => {
    let pulled = 0;
    let requests = 0;
    const fetch: FetchLike = async () => {
      requests++;
      return new Response(
        new ReadableStream({
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(1000).fill(0x20));
          },
        }),
      );
    };
    const error = await rejection(
      discover("https://x.example", { fetch, maxBodyBytes: 10_000, sleep: async () => {} }),
    );
    expect(error.message).toContain("the body is larger than 10000 bytes (maxBodyBytes)");
    expect(requests).toBe(1);
    expect(pulled).toBeLessThan(20);
    // A fetch with no stream is checked by what it returned.
    const plain: FetchLike = async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => " ".repeat(10_001),
    });
    const text = await rejection(
      discover("https://x.example", { fetch: plain, maxBodyBytes: 10_000 }),
    );
    expect(text.message).toContain("larger than 10000 bytes");
    // In bytes, not characters: a euro sign is three.
    const euros: FetchLike = async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => "€".repeat(3334),
    });
    const wide = await rejection(
      discover("https://x.example", { fetch: euros, maxBodyBytes: 10_000 }),
    );
    expect(wide.message).toContain("larger than 10000 bytes");
  });

  it("says when the answer is a web page", async () => {
    const fetch: FetchLike = async () => new Response("<!doctype html><title>Home</title>");
    const error = await rejection(discover("https://x.example", { fetch }));
    expect(error.message).toContain("this looks like an HTML page, is the base URL right?");
  });
});

describe("the base URL and the feed id", () => {
  it("refuses a host with no scheme when the platform's fetch would read it as a path", () => {
    for (const [url, meant] of [
      ["feed.example.com", "https://feed.example.com"],
      ["localhost:4000/x", "https://localhost:4000/x"],
      ["myhost:4000", "https://myhost:4000"],
    ] as const)
      expect(() => followFeed(url)).toThrow(`did you mean ${meant}?`);
    for (const url of ["/feeds", "./feeds.v1", "discovery.json", "https://feed.example.com", ""])
      if (url !== "") expect(() => followFeed(url)).not.toThrow();
    expect(() =>
      followFeed("feed.example.com", { fetch: async () => new Response("") }),
    ).not.toThrow();
  });

  it("lists the feeds when the one named is not there", async () => {
    const test = await createTestFeed({ snapshots: 0 });
    const discovery = await discover(test.baseUrl, { fetch: test.fetch });
    expect(() => selectFeed(discovery, "other")).toThrow(
      `lists no feed other; it lists ${test.feedId}`,
    );
  });
});

describe("a snapshot published during a sync", () => {
  it("reads the log again when an archive names a newer head", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    let raced = false;
    host.answer = async (path) => {
      if (path.includes("/archive/") && !raced) {
        raced = true;
        await test.correct(START, METRIC, "99");
      }
      return undefined;
    };
    const logs: string[] = [];
    const feed = followFeed(host.baseUrl, {
      fetch: host.fetch,
      ledger: ledgerOf(test),
      onEvent: (e) => {
        if (e.type === "log") logs.push(String(e.log.log?.size));
      },
    });
    const result = await feed.sync();
    expect(result.blocked).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.items.every((i) => i.ok)).toBe(true);
    expect(logs).toEqual(["2", "3"]);
    expect(result.heads.map((h) => h.size)).toEqual(["3"]);
    // The correction was in the archive it read, so it already applies.
    expect(result.recovered.map((i) => i.verification.itemId)).toContain(
      `${test.feedId}:${METRIC}:${EXAMPLE_ASSET}:all:${START}:r2`,
    );
    expect(result.unserved).toEqual([]);
    expect((await feed.sync()).ok).toBe(true);
  });

  it("reads an archive again when the log gained a snapshot of its date after it", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const second = "2027-01-02T00:00:00Z";
    // The first date's archive comes from a moment before the correction, the second's from after:
    // the newer head shows only when the second is checked.
    const old = await (await test.fetch(`${test.baseUrl}/${test.feedId}/archive/${START}`)).text();
    let served = 0;
    host.answer = async (path) => {
      if (path.endsWith(`/archive/${START}`) && served++ === 0)
        return new Response(old, { headers: { "content-type": "application/json" } });
      if (path.endsWith(`/archive/${second}`) && test.items().length === 12) {
        await test.correct(START, METRIC, "99");
        await test.correct(second, METRIC, "98");
      }
      return undefined;
    };
    const result = await followFeed(host.baseUrl, { fetch: host.fetch }).sync();
    expect(result.blocked).toEqual([]);
    expect(result.ok).toBe(true);
    expect(served).toBe(2);
    expect(result.archives.map((a) => a.snapshots.length)).toEqual([2, 2]);
    expect(result.heads.map((h) => h.size)).toEqual(["4"]);
  });

  it("gives up on a host whose archive always names a head its log does not have", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const old = await (await test.fetch(`${test.baseUrl}/${test.feedId}/log`)).text();
    await test.correct(START, METRIC, "99");
    host.answer = (path) =>
      path.endsWith("/log")
        ? new Response(old, { headers: { "content-type": "application/json" } })
        : undefined;
    const result = await followFeed(host.baseUrl, { fetch: host.fetch }).sync();
    expect(result.ok).toBe(false);
    // The log it does serve verified, and later logs must extend it.
    expect(result.heads.map((h) => h.size)).toEqual(["2"]);
    expect(result.blocked.some((b) => b.includes("a new head arrived, read both again"))).toBe(
      true,
    );
    expect(host.log.filter((p) => p.endsWith("/log")).length).toBeLessThanOrEqual(4);
  });
});

describe("what a sync reports", () => {
  it("is ok with nothing to say on an honest feed, new items or none", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const feed = followFeed(test.baseUrl, { fetch: test.fetch });
    expect(feed.problems()).toEqual([]);
    for (const items of [12, 0]) {
      const result = await feed.sync();
      expect(result.items).toHaveLength(items);
      expect(result).toMatchObject({
        ok: true,
        complete: true,
        blocked: [],
        pending: 0,
        rejected: 0,
        conflicted: 0,
        stale: null,
        recovered: [],
        unserved: [],
      });
    }
    expect(feed.problems()).toEqual([]);
  });

  it("says why items are held when an archive cannot be read, and recovers", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const host = hostOf(test);
    const { sleep } = noSleep();
    host.answer = (path) =>
      path.endsWith("/archive/2027-01-02T00:00:00Z")
        ? new Response("", { status: 503 })
        : undefined;
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, sleep });
    const held = await feed.sync();
    expect(held).toMatchObject({ ok: false, complete: true, pending: 6 });
    expect(held.blocked[0]).toBe(
      `archive 2027-01-02T00:00:00Z: ${host.baseUrl}/${test.feedId}/archive/2027-01-02T00:00:00Z answered HTTP 503`,
    );
    expect(feed.problems()).toEqual(held.blocked);
    // Only that snapshot's own items wait.
    expect(feed.items()).toHaveLength(12);
    expect(feed.latest()[0]?.as_of).toBe("2027-01-03T00:00:00Z");
    expect(held.heads.map((h) => h.size)).toEqual(["3"]);
    host.answer = () => undefined;
    const again = await feed.sync();
    expect(again).toMatchObject({ ok: true, pending: 0 });
    expect(feed.items()).toHaveLength(18);
    expect(feed.problems()).toEqual([]);
  });

  it("names a tampered snapshot; a rejected copy alone does not make a later sync fail", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    const id = test.items()[0]?.item_id ?? "";
    // Only the page is altered: the archive's own copy is taken instead.
    host.edit = (path, doc) => {
      if (!path.includes("/feed.json")) return;
      for (const item of doc.items as { item_id: string; value: string }[])
        if (item.item_id === id) item.value = "999";
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    const first = await feed.sync();
    expect(first).toMatchObject({ ok: true, rejected: 1, pending: 0 });
    expect(first.recovered.map((i) => i.verification.itemId)).toEqual([id]);
    // The page did serve that id, altered: it was not left out.
    expect(first.unserved).toEqual([]);
    expect(feed.items()).toHaveLength(6);

    test.tamper(id);
    const tampered = await followFeed(test.baseUrl, { fetch: test.fetch }).sync();
    expect(tampered.ok).toBe(false);
    expect(tampered.blocked.some((b) => b.startsWith(`snapshot ${START} r1: `))).toBe(true);
  });
});

describe("a long first read", () => {
  it("accepts every snapshot but the one whose archive is lost", async () => {
    const test = await createTestFeed({ snapshots: 30 });
    const host = hostOf(test);
    const lost = "2027-01-10T00:00:00Z";
    host.answer = (path) =>
      path.endsWith(`/archive/${lost}`) ? new Response("", { status: 404 }) : undefined;
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    const first = await feed.sync();
    expect(first.ok).toBe(false);
    expect(first.pending).toBe(6);
    expect(feed.items()).toHaveLength(29 * 6);
    expect(first.heads.map((h) => h.size)).toEqual(["30"]);
    // It stays the only one left out, and new snapshots are read as they come.
    await test.publish();
    expect((await feed.sync()).pending).toBe(6);
    expect(feed.latest()[0]?.as_of).toBe(test.lastAsOf);
    host.answer = () => undefined;
    host.log.length = 0;
    const saved = JSON.parse(JSON.stringify(feed.toJSON()));
    const resumed = followFeed(host.baseUrl, { fetch: host.fetch, state: saved });
    expect(await resumed.sync()).toMatchObject({ ok: true, pending: 0 });
    expect(resumed.items()).toHaveLength(31 * 6);
    expect(host.log.filter((p) => p.includes("/archive/"))).toEqual([
      `/${test.feedId}/archive/${lost}`,
    ]);
  });

  it("goes on past a whole batch that cannot be read while the newest archive answers", async () => {
    const test = await createTestFeed({ snapshots: 30 });
    const host = hostOf(test);
    const old = (path: string) => path.includes("/archive/") && !/2027-01-(3|2[5-9])/.test(path);
    host.answer = (path) => (old(path) ? new Response("", { status: 404 }) : undefined);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    const first = await feed.sync();
    expect(first.pending).toBe(24 * 6);
    expect(feed.items()).toHaveLength(6 * 6);
  });

  it("stops asking a host none of whose archives answer", async () => {
    const test = await createTestFeed({ snapshots: 60 });
    const host = hostOf(test);
    host.answer = (path) =>
      path.includes("/archive/") ? new Response("", { status: 404 }) : undefined;
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    const first = await feed.sync();
    expect(first.pending).toBe(60 * 6);
    // One batch, and the newest one to tell whether the host answers.
    expect(host.log.filter((p) => p.includes("/archive/"))).toHaveLength(25);
    expect(first.items.at(-7)?.problems).toContain("archive: not read, the host stopped answering");
  });

  it("reads archives a few at a time, and reports them in date order", async () => {
    const test = await createTestFeed({ snapshots: 10 });
    const host = hostOf(test);
    let running = 0;
    let most = 0;
    const fetch = async (url: string, init?: RequestInit) => {
      if (!url.includes("/archive/")) return host.fetch(url, init);
      running++;
      most = Math.max(most, running);
      // The first dates take longest.
      const day = Number(url.slice(-2)) % 31;
      for (let i = 0; i < 40 - day * 3; i++) await Promise.resolve();
      try {
        return await host.fetch(url, init);
      } finally {
        running--;
      }
    };
    const asOfs: string[] = [];
    const onEvent = (e: FollowEvent) => {
      if (e.type === "archive") asOfs.push(e.archive.asOf);
    };
    const feed = followFeed(host.baseUrl, { fetch, concurrency: 3, onEvent });
    expect((await feed.sync()).ok).toBe(true);
    expect(most).toBe(3);
    expect(asOfs).toHaveLength(10);
    expect(asOfs).toEqual([...asOfs].sort());
    await expect(followFeed(host.baseUrl, { fetch, concurrency: 0 }).sync()).rejects.toThrow(
      "concurrency",
    );
  });
});

describe("items the pages leave out", () => {
  it("takes a hidden correction from the archive the sync read", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    await test.correct(START, METRIC, "99");
    await test.publish();
    const host = hostOf(test);
    host.edit = hideItems((id) => id.endsWith(":r2"));
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    const result = await feed.sync();
    const id = `${test.feedId}:${METRIC}:${EXAMPLE_ASSET}:all:${START}`;
    expect(result.unserved).toContain(`${id}:r2`);
    expect(result.recovered.every((i) => i.ok)).toBe(true);
    expect(result.newlyEffective.map((i) => i.item_id)).toContain(`${id}:r2`);
    expect(feed.items().map((i) => i.item_id)).not.toContain(id);
    // Stored once: the next sync has nothing left to say.
    expect(await feed.sync()).toMatchObject({ ok: true, unserved: [], recovered: [] });
  });

  it("reads the archive of a snapshot it was served nothing of, once the pages move past it", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    await feed.sync();
    await test.correct(START, METRIC, "99");
    host.edit = hideItems((id) => id.endsWith(":r2"));
    await test.publish();
    const result = await feed.sync();
    expect(result.archives.map((a) => a.asOf)).toEqual([START, "2027-01-03T00:00:00Z"]);
    expect(result.unserved).toContain(`${test.feedId}:${METRIC}:${EXAMPLE_ASSET}:all:${START}:r2`);
    expect(result.ok).toBe(true);
    // Compared once: another day reads its own archive only.
    await test.publish();
    const next = await feed.sync();
    expect(next.archives.map((a) => a.asOf)).toEqual(["2027-01-04T00:00:00Z"]);
    expect(next.unserved).toEqual([]);
  });

  it("does not fetch the history before the cursor a caller started from", async () => {
    const test = await createTestFeed({ snapshots: 4 });
    const discovery = await discover(test.baseUrl, { fetch: test.fetch });
    const feed = selectFeed(discovery);
    const poll = await pollFeed(feed, null, { discovery, fetch: test.fetch });
    await test.publish();
    const host = hostOf(test);
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: poll.state,
      fetch: host.fetch,
    });
    expect(result).toMatchObject({ ok: true, recovered: [], unserved: [] });
    expect(result.archives.map((a) => a.asOf)).toEqual(["2027-01-05T00:00:00Z"]);
    expect(result.state.compared).toBe("5");
  });

  it("heals a store that lost items, from a state saved without a comparison", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const feed = followFeed(test.baseUrl, { fetch: test.fetch });
    await feed.sync();
    const saved = JSON.parse(JSON.stringify(feed.toJSON()));
    delete saved.poll.compared;
    delete saved.publisher;
    saved.store.items = saved.store.items.filter(
      (c: { item: { as_of: string } }) => !c.item.as_of.startsWith("2027-01-02T00:00:00Z"),
    );
    await test.publish();
    const healed = followFeed(test.baseUrl, { fetch: test.fetch, state: saved });
    expect((await healed.sync()).ok).toBe(true);
    expect(healed.items()).toHaveLength(24);
  });
});

describe("a host that stopped", () => {
  it("is stale once the ledger archived the head it still serves", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const ledger = ledgerOf(test);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, ledger });
    await feed.sync();
    // Nothing new on the ledger: one lookup, and no log read.
    host.log.length = 0;
    ledger.asked.length = 0;
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null, log: null });
    expect(ledger.asked).toHaveLength(1);
    expect(host.log.filter((p) => p.includes("/log"))).toEqual([]);

    // Frozen: the host answers as it did, and the ledger moved on.
    const frozen = new Map<string, Response>();
    const paths = [...new Set(host.log), `/${test.feedId}/log`];
    for (const p of paths) frozen.set(p, await test.fetch(`${test.baseUrl}${p}`));
    host.answer = (p) => frozen.get(p)?.clone();
    await test.publish();
    const result = await feed.sync();
    expect(result.items).toEqual([]);
    expect(result.stale).toContain("Canton does not show it as active");
    expect(result.ok).toBe(true);
    expect(feed.problems()).toEqual([`stale: ${result.stale}`]);
    expect(feed.latest().length).toBeGreaterThan(0);

    // A log that moved on while the pages did not.
    host.answer = (p) => (p.includes("/feed.json") ? frozen.get(p)?.clone() : undefined);
    const withheld = await feed.sync();
    expect(withheld.stale).toContain("the log lists 1 snapshot(s) after the newest head");
    expect(withheld.heads.map((h) => h.size)).toEqual(["2"]);
    host.answer = () => undefined;
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null });
  });

  it("is not stale when only the feed's observers changed", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const ledger = ledgerOf(test);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, ledger });
    await feed.sync();
    const [recorded] = feed.toJSON().heads;
    // The same declaration under a new contract id: the log names both.
    const changed = "00".padEnd(66, "c");
    const old = recorded?.contract_id ?? "";
    host.edit = (path, doc) => {
      if (!path.endsWith("/log")) return;
      const log = doc as unknown as Awaited<ReturnType<typeof logOf>>;
      log.head.contract_id = changed;
      const last = log.entries.at(-1);
      if (last) last.observer_changes = [changed];
    };
    const active = await ledger.fetchDeclaration(old, { publisher_party: "" });
    ledger.fetchDeclaration = async (id) =>
      id === changed ? active : { status: "archived", template_id: "" };
    expect(await feed.sync()).toMatchObject({ ok: true, blocked: [], stale: null });
    expect(feed.toJSON().heads).toEqual([
      { ...recorded, contract_id: changed, seen_at: expect.any(String) },
    ]);
  });

  it("is not looked up without archived reads, unless asked", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const { readsArchived: _, ...disclosure } = ledgerOf(test);
    const feed = followFeed(test.baseUrl, { fetch: test.fetch, ledger: disclosure });
    await feed.sync();
    disclosure.asked.length = 0;
    await feed.sync();
    expect(disclosure.asked).toEqual([]);
    const asking = followFeed(test.baseUrl, {
      fetch: test.fetch,
      ledger: disclosure,
      checkIdleHead: true,
      state: feed.toJSON(),
    });
    expect(await asking.sync()).toMatchObject({ ok: true, stale: null });
    expect(disclosure.asked).toHaveLength(1);
  });

  it("reports a failed idle lookup as a problem, not as staleness", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const ledger = ledgerOf(test);
    const feed = followFeed(test.baseUrl, { fetch: test.fetch, ledger });
    await feed.sync();
    ledger.fetchDeclaration = async () => {
      throw new Error("ledger down");
    };
    const result = await feed.sync();
    expect(result).toMatchObject({ ok: false, stale: null });
    expect(result.blocked[0]).toMatch(/^ledger: the lookup of the head .* failed: ledger down$/);
  });
});

describe("the publisher followed", () => {
  it("is pinned by the first sync, and expected when the caller knows it", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    const first = followFeed(host.baseUrl, { fetch: host.fetch });
    await first.sync();
    const state = first.toJSON();
    expect(state.publisher).toEqual({ party_id: "test-publisher::1220test", network: "devnet" });

    host.edit = (path, doc) => {
      if (!path.includes("/.well-known/")) return;
      (doc.publisher as { party_id: string }).party_id = "attacker::1220evil";
      doc.network = "mainnet";
    };
    host.log.length = 0;
    const resumed = followFeed(host.baseUrl, { fetch: host.fetch, state });
    const error = await rejection(resumed.sync());
    expect(error.message).toContain("names publisher attacker::1220evil, expected test-publisher");
    expect(error.message).toContain("names network mainnet, expected devnet");
    // Refused before any page was read.
    expect(host.log).toHaveLength(1);
    expect(resumed.items()).toHaveLength(6);

    const expecting = followFeed(host.baseUrl, {
      fetch: host.fetch,
      expect: { partyId: "test-publisher::1220test" },
    });
    await expect(expecting.sync()).rejects.toThrow("expected test-publisher::1220test");
    expect(() =>
      followFeed(host.baseUrl, { state: { ...state, publisher: { party_id: 1 } } as never }),
    ).toThrow("publisher is not");
  });
});

describe("a host that never ends", () => {
  it("throws when the feed's cursors repeat, in one sync or over several", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const host = hostOf(test);
    let page = 0;
    host.edit = (path, doc) => {
      if (!path.includes("/feed.json")) return;
      doc.items = (doc.items as unknown[]).slice(0, 1);
      doc.next = `c${++page % 3}`;
      doc.has_more = true;
    };
    // The feed itself knows none of these cursors.
    const page1 = await (await test.fetch(`${test.baseUrl}/${test.feedId}/feed.json`)).text();
    host.answer = (path) => {
      if (!path.includes("/feed.json")) return undefined;
      const doc = JSON.parse(page1);
      host.edit(path, doc);
      return new Response(JSON.stringify(doc));
    };
    await expect(followFeed(host.baseUrl, { fetch: host.fetch }).sync()).rejects.toThrow(
      "its cursors repeat",
    );
    page = 0;
    const slow = followFeed(host.baseUrl, { fetch: host.fetch, maxPages: 1 });
    const all = async () => {
      for (let n = 0; n < 20; n++) if ((await slow.sync()).complete) return;
    };
    await expect(all()).rejects.toThrow("its cursors repeat");
    expect(page).toBeLessThan(10);
  });

  it("loses none of the new items of the sync whose cursor repeats", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const host = hostOf(test);
    const all = JSON.parse(
      await (await test.fetch(`${test.baseUrl}/${test.feedId}/feed.json`)).text(),
    );
    let page = 0;
    host.answer = (path) => {
      if (!path.includes("/feed.json")) return undefined;
      // One new item a page, on four pages with three cursors.
      const items = all.items.slice(page, page + 1);
      const next = `c${page++ % 3}`;
      return new Response(JSON.stringify({ ...all, items, next, has_more: true }));
    };
    // Without the archives, which would bring the items of later pages with the first.
    const options = { fetch: host.fetch, maxPages: 1, checkArchive: false };
    const follower = followFeed(host.baseUrl, options);
    const given: string[] = [];
    const run = async () => {
      for (;;) given.push(...(await follower.sync()).newlyEffective.map((i) => i.item_id));
    };
    await expect(run()).rejects.toThrow("its cursors repeat");
    expect(given).toHaveLength(4);
    expect(given.sort()).toEqual(
      follower
        .items()
        .map((i) => i.item_id)
        .sort(),
    );
  });

  it("stops at maxLogPages, and starts a log again whose head moves between its pages", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const discovery = await discover(test.baseUrl, { fetch: test.fetch });
    const feed = selectFeed(discovery);
    const full = await logOf(test);
    // One entry a page.
    const paged = (start: number, doc = full) => {
      const { next_start: _, ...rest } = doc;
      const next = start + 1 < doc.entries.length ? { next_start: String(start + 1) } : {};
      return {
        ...rest,
        entries: doc.entries.slice(start, start + 1),
        ...next,
      };
    };
    const fetch: FetchLike = async (url) => {
      const start = Number(new URL(url).searchParams.get("start") ?? "0");
      return new Response(JSON.stringify(paged(start)));
    };
    const limited = await verifyLog(feed, { discovery, fetch, maxLogPages: 2 });
    expect(limited.problems).toEqual([
      "the log has more than 2 page(s), read 2 of 3 entries (maxLogPages)",
    ]);
    const read = await verifyLog(feed, { discovery, fetch, maxLogPages: 3 });
    expect(read.problems).toEqual([]);

    await test.publish();
    const newer = await logOf(test);
    let requests = 0;
    const moving: FetchLike = async (url) => {
      const start = Number(new URL(url).searchParams.get("start") ?? "0");
      return new Response(JSON.stringify(paged(start, requests++ < 2 ? full : newer)));
    };
    const moved = await verifyLog(feed, { discovery, fetch: moving });
    expect(moved.problems).toEqual([]);
    expect(moved.log?.size).toBe(4);
  });
});

describe("recorded heads", () => {
  it("keep one head per feed, however many syncs", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const feed = followFeed(test.baseUrl, { fetch: test.fetch });
    for (let day = 0; day < 4; day++) {
      await feed.sync();
      await test.publish();
    }
    await feed.sync();
    expect(feed.toJSON().heads.map((h) => h.size)).toEqual(["5"]);
  });
});
