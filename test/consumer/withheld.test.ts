/**
 * What a host cannot make the consumer forget: the log it showed first when
 * it later shows another history, a snapshot it leaves out of its pages while
 * something else fails, and the newest snapshot it holds back. Each has an
 * honest counterpart that must pass.
 */
import { describe, expect, it, vi } from "vitest";
import {
  type FollowEvent,
  type FollowState,
  followFeed,
  ItemStore,
  type SyncResult,
} from "../../src/consumer/index.js";
import { ed25519SeedSigner, itemLeafHash, signItem } from "../../src/core/index.js";
import type { CadfItem } from "../../src/core/types.js";
import { createTestFeed, type TestFeed } from "../../src/testing/index.js";
import { EXAMPLE_ASSET } from "../helpers/feed.js";
import { hideItems, hostOf, ledgerOf, newMethodology } from "../helpers/host.js";
import { addDays, at } from "../helpers/time.js";

const METRIC = "example.com/issuers_count";
const START = "2027-01-01T00:00:00Z";
const json = (text: string) =>
  new Response(text, { headers: { "content-type": "application/json" } });
const saved = (feed: { toJSON(): FollowState }): FollowState =>
  JSON.parse(JSON.stringify(feed.toJSON()));
type Signed = { key_id: string; sig: string };
/** Another signature than `sig`. */
const broken = (sig: string) => `${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}`;
const isCorrection = (id: string) => id.endsWith(":r2");
const correctionOf = (test: TestFeed) =>
  `${test.feedId}:${METRIC}:${EXAMPLE_ASSET}:all:${START}:r2`;
/** The value in use of the metric the tests correct. */
const countOf = (feed: { items(): CadfItem[] }) =>
  feed.items().find((i) => i.metric === METRIC && i.as_of.startsWith(START))?.value;
const sizes = (result: SyncResult) => result.heads.map((h) => h.size);

interface ServedItem {
  item_id: string;
  as_of: string;
  signature: Signed;
}
interface ServedSnapshot {
  signing_key_id: string;
  declaration: { record_time: string };
  items: ServedItem[];
}

/** `edit` for a host that changes items alike in its pages and, with their `snapshot`, its archive. */
function editSnapshots(change: (item: ServedItem, snapshot?: ServedSnapshot) => void) {
  return (path: string, doc: Record<string, unknown>) => {
    if (path.includes("/feed.json")) for (const i of doc.items as ServedItem[]) change(i);
    if (!path.includes("/archive/")) return;
    for (const s of doc.snapshots as ServedSnapshot[]) for (const i of s.items) change(i, s);
  };
}

/** The day before a quarter ends, so that the next day releases every series. */
/** Every metric is released on the first day, so none of the second day's items is a hold. */
const QUARTER = { start: "2026-12-31T00:00:00Z" };

/**
 * The host of a publisher whose clock ran ahead on `date`: it signed items whose
 * `released_at` is after their declaration's record time, which nothing can change.
 */
async function signedTooEarly(test: TestFeed, asOf: string) {
  const record_time = at(addDays(asOf, -1), "12:00:00");
  const signed = new Map<string, CadfItem>();
  for (const item of test.items().filter((i) => i.as_of.startsWith(asOf))) {
    const { signature, ...rest } = structuredClone(item);
    if (!signature || !rest.evidence.anchor) throw new Error("expected a served item");
    rest.evidence.anchor.record_time = record_time;
    // The fixed key of every test feed.
    const signer = ed25519SeedSigner(signature.key_id, new Uint8Array(32).fill(7));
    signed.set(item.item_id, await signItem(rest, signer));
  }
  return editSnapshots((item, snapshot) => {
    const own = signed.get(item.item_id);
    if (!own) return;
    Object.assign(item, own);
    if (snapshot) snapshot.declaration.record_time = record_time;
  });
}

describe("a log read again during a sync", () => {
  /** Two histories under one key: the second corrects its first day, and goes on `more` days. */
  async function fork() {
    const first = await createTestFeed({ snapshots: 30 });
    const second = await createTestFeed({ snapshots: 1 });
    await second.correct(START, METRIC, "99");
    for (let i = 0; i < 28; i++) await second.publish();
    const logUrl = `${first.baseUrl}/${first.feedId}/log`;
    const short = await (await second.fetch(logUrl)).text();
    await second.publish();
    await second.publish();
    return { first, second, short };
  }

  /** Serves the first history, and the second one from its 25th date on. */
  function forkedHost(
    { first, second }: Awaited<ReturnType<typeof fork>>,
    log: (read: number) => Response | undefined,
  ) {
    const late = (asOf: string) => asOf >= "2027-01-25T00:00:00Z";
    const host = hostOf(first);
    let reads = 0;
    host.answer = async (path) => {
      const url = `${first.baseUrl}${path}`;
      if (path.endsWith("/log")) return log(++reads) ?? second.fetch(url);
      if (path.includes("/archive/") && late(path.slice(-20))) return second.fetch(url);
      if (!path.endsWith("/feed.json?since=start")) return undefined;
      const page = (await (await first.fetch(url)).json()) as { items: CadfItem[] };
      const of = (test: TestFeed, wanted: boolean) =>
        test.items().filter((i) => late(i.as_of) === wanted);
      const end = (await (await second.fetch(url.replace("since=start", ""))).json()) as object;
      return json(
        JSON.stringify({
          ...page,
          ...("next" in end ? { next: end.next } : {}),
          has_more: false,
          items: [...of(first, false), ...of(second, true)],
        }),
      );
    };
    return host;
  }

  it("must extend every log read before it, a fork that failed in between included", async () => {
    const feeds = await fork();
    const { first, second, short } = feeds;
    const own = await (await first.fetch(`${first.baseUrl}/${first.feedId}/log`)).text();
    const host = forkedHost(feeds, (read) =>
      read === 1 ? json(own) : read === 2 ? json(short) : undefined,
    );
    const reads: [boolean, number | undefined][] = [];
    const onEvent = (e: FollowEvent) => {
      if (e.type === "log") reads.push([e.log.ok, e.log.log?.size]);
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, onEvent });
    const result = await feed.sync();
    // The third log extends the second, and neither extends the first.
    expect(reads.slice(0, 2)).toEqual([
      [true, 30],
      [false, 30],
    ]);
    expect(reads.slice(2).every(([ok]) => !ok)).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.blocked.join("\n")).toContain("the publisher rebuilt its history");
    // The first 24 dates were accepted through the first log, whose head is kept.
    expect(feed.items()).toHaveLength(24 * 6);
    const { head } = JSON.parse(own);
    expect(result.heads.map((h) => [h.size, h.root])).toEqual([["30", head.history.root]]);

    await second.publish();
    host.answer = (path) => second.fetch(`${host.baseUrl}${path}`);
    const next = await feed.sync();
    expect(next.ok).toBe(false);
    expect(next.heads).toEqual(result.heads);
  });

  it("must extend one the ledger showed as archived too", async () => {
    const first = await createTestFeed({ snapshots: 2 });
    const second = await createTestFeed({ snapshots: 1 });
    await second.correct(START, METRIC, "99");
    const logUrl = `${first.baseUrl}/${first.feedId}/log`;
    const own = await (await first.fetch(logUrl)).text();
    const short = await (await second.fetch(logUrl)).text();
    await second.publish();
    const host = hostOf(second);
    let reads = 0;
    host.answer = (path) => {
      if (!path.endsWith("/log")) return undefined;
      reads++;
      return reads === 1 ? json(own) : reads === 2 ? json(short) : undefined;
    };
    // Canton shows the head of the first log as archived, so the log is read again at once.
    const ledger = ledgerOf(second);
    const { fetchDeclaration } = ledger;
    const gone = JSON.parse(own).head.contract_id;
    ledger.fetchDeclaration = async (id, context) =>
      id === gone ? { status: "archived", template_id: "" } : fetchDeclaration(id, context);
    const result = await followFeed(host.baseUrl, { fetch: host.fetch, ledger }).sync();
    expect(reads).toBeGreaterThan(2);
    expect(result.ok).toBe(false);
    expect(result.heads).toEqual([]);
    expect(result.blocked.join("\n")).toContain("the publisher rebuilt its history");
  });

  it("may be an older copy from a cache once: a newer one that extends both is accepted", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const old = await (await test.fetch(`${test.baseUrl}/${test.feedId}/log`)).text();
    await test.publish();
    let reads = 0;
    host.answer = async (path) => {
      if (path.endsWith(`/archive/${START}`) && test.items().length === 18)
        await test.correct(START, METRIC, "99");
      return path.endsWith("/log") && ++reads === 2 ? json(old) : undefined;
    };
    const result = await followFeed(host.baseUrl, { fetch: host.fetch }).sync();
    expect(reads).toBe(3);
    expect(result).toMatchObject({ ok: true, blocked: [], stale: null });
    expect(sizes(result)).toEqual(["4"]);
  });
});

describe("an item left out of the pages that cannot be checked yet", () => {
  /** A reader of two days, then a hidden correction of the first and a day under a new methodology. */
  async function hiddenCorrection() {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0 });
    await feed.sync();
    await test.correct(START, METRIC, "99");
    const methodology = newMethodology(test);
    await test.publish();
    host.answer = methodology.serve;
    host.edit = hideItems(isCorrection);
    return { test, host, feed, down: methodology.down };
  }

  it("is held pending, named, and applied once its methodology can be read", async () => {
    const { test, feed, down } = await hiddenCorrection();
    down.add("old");
    const held = await feed.sync();
    expect(held).toMatchObject({ ok: false, pending: 1, recovered: [] });
    expect(held.unserved).toEqual([correctionOf(test)]);
    expect(held.blocked.join("\n")).toMatch(/could not read methodology .* HTTP 503/);
    // Named once, and held as long as it takes, across a restart.
    const waiting = await feed.sync();
    expect(waiting).toMatchObject({ ok: false, pending: 1, unserved: [] });
    down.clear();
    const { baseUrl, fetch } = hostOf(test);
    const resumed = followFeed(baseUrl, { fetch, state: saved(feed) });
    const healed = await feed.sync();
    expect(healed).toMatchObject({ ok: true, pending: 0, blocked: [], unserved: [] });
    expect(healed.newlyEffective.map((i) => i.item_id)).toEqual([correctionOf(test)]);
    expect(countOf(feed)).toBe("99");
    expect(resumed.store.pending()).toHaveLength(1);
  });

  for (const [how, alter] of [
    ["its signature", (x: Signed) => ({ ...x, sig: `A${x.sig.slice(1)}` })],
    ["its key, one nobody published", (x: Signed) => ({ ...x, key_id: "nobodys-key" })],
  ] as [string, (x: Signed) => Signed][])
    it(`is read from the archive until its copy there is whole, when the host altered ${how}`, async () => {
      const { test, host, feed } = await hiddenCorrection();
      const hide = host.edit;
      // The snapshot's root covers neither: only the item's own checks fail.
      host.edit = (path, doc) => {
        hide(path, doc);
        if (!path.includes("/archive/")) return;
        for (const snapshot of doc.snapshots as {
          signing_key_id: string;
          items: { item_id: string; signature: Signed }[];
        }[])
          for (const item of snapshot.items)
            if (isCorrection(item.item_id)) {
              item.signature = alter(item.signature);
              snapshot.signing_key_id = item.signature.key_id;
            }
      };
      for (let i = 0; i < 3; i++) {
        const held = await feed.sync();
        expect(held).toMatchObject({ ok: false, pending: 0, rejected: 0, unserved: [] });
        expect(held.blocked).toHaveLength(1);
        expect(held.blocked[0]).toMatch(
          /^archive 2027-01-01T00:00:00Z: the pages leave out an item, and its copy fails: .*:r2: signature: /,
        );
      }
      host.edit = hide;
      const resumed = followFeed(host.baseUrl, { fetch: host.fetch, state: saved(feed) });
      expect(resumed.toJSON().poll?.unresolved).toEqual(["2"]);
      const healed = await resumed.sync();
      expect(healed).toMatchObject({ ok: true, items: [], unserved: [correctionOf(test)] });
      expect(healed.recovered).toHaveLength(1);
      expect(countOf(resumed)).toBe("99");
      expect(resumed.toJSON().poll?.unresolved).toBeUndefined();
    });

  for (const [how, alter, rejected] of [
    ["its signature", (x: Signed) => ({ ...x, sig: `A${x.sig.slice(1)}` }), 1],
    ["its key, one nobody published", (x: Signed) => ({ ...x, key_id: "nobodys-key" }), 0],
  ] as [string, (x: Signed) => Signed, number][])
    it(`is not forgotten when the pages and the archive both served it with ${how} altered`, async () => {
      const test = await createTestFeed({ snapshots: 2 });
      const host = hostOf(test);
      let feed = followFeed(host.baseUrl, { fetch: host.fetch });
      await feed.sync();
      await test.correct(START, METRIC, "99");
      host.edit = editSnapshots((item, snapshot) => {
        if (!isCorrection(item.item_id)) return;
        item.signature = alter(item.signature);
        if (snapshot) snapshot.signing_key_id = item.signature.key_id;
      });
      // The host goes on for a while, and a newer day passes: the pages never serve it again.
      for (let i = 0; i < 3; i++) {
        const held = await feed.sync();
        expect(held).toMatchObject({ ok: false, pending: 1 - rejected, rejected, unserved: [] });
        expect(held.blocked.join("\n")).toContain("signature: ");
        expect(feed.toJSON().poll?.unresolved).toEqual(["2"]);
        await test.publish();
        feed = followFeed(host.baseUrl, { fetch: host.fetch, state: saved(feed) });
      }
      host.edit = () => {};
      const healed = await feed.sync();
      expect(healed.recovered.map((i) => i.verification.itemId)).toEqual([correctionOf(test)]);
      expect(healed.blocked.join("\n")).not.toContain("the pages");
      expect(countOf(feed)).toBe("99");
      expect(feed.toJSON().poll?.unresolved).toBeUndefined();
      expect(healed.ok).toBe(rejected === 1);
    });

  for (const [how, damage] of [
    ["another value", { value: "98" }],
    ["no valid value", { value: "ninety-nine" }],
  ] as [string, object][])
    for (const down of ["/archive/", "/log"])
      for (const maxPages of [undefined, 1])
        it(`is not forgotten when the pages last served two with ${how} while ${down} was down, ${maxPages ? "one page a sync" : "all pages at once"}`, async () => {
          const test = await createTestFeed({ snapshots: 3 });
          const host = hostOf(test);
          const options = { fetch: host.fetch, retries: 0, ...(maxPages ? { maxPages } : {}) };
          let feed = followFeed(host.baseUrl, options);
          for (let i = 0; i < 3; i++) await feed.sync();
          await test.correct(START, METRIC, "99");
          await test.correct("2027-01-02T00:00:00Z", METRIC, "100");
          host.edit = (path, doc) => {
            if (!path.includes("/feed.json")) return;
            for (const i of doc.items as ServedItem[])
              if (isCorrection(i.item_id)) Object.assign(i, damage);
          };
          host.answer = (path) =>
            path.includes(down) ? new Response("", { status: 503 }) : undefined;
          // The cursor is past them, so every later page is empty.
          for (let i = 0; i < 4; i++) {
            const held = await feed.sync();
            expect(held).toMatchObject({ ok: false, unserved: [] });
            expect(held.pending + held.rejected).toBe(2);
            feed = followFeed(host.baseUrl, { ...options, state: saved(feed) });
          }
          host.answer = () => undefined;
          const healed = await feed.sync();
          expect(healed.recovered.map((i) => i.verification.itemId)).toEqual(
            [START, "2027-01-02T00:00:00Z"].map((d) => correctionOf(test).replace(START, d)),
          );
          expect(healed).toMatchObject({ ok: true, blocked: [], pending: 0, rejected: 2 });
          expect(countOf(feed)).toBe("99");
          expect(feed.toJSON().poll?.unresolved).toBeUndefined();
        });

  it("is taken from the archive by a reader that starts from a cursor and got only altered copies", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const first = followFeed(host.baseUrl, { fetch: host.fetch });
    await first.sync();
    const cursor = first.toJSON().poll?.cursor as string;
    await test.correct(START, METRIC, "99");
    host.edit = (path, doc) => {
      if (!path.includes("/feed.json")) return;
      for (const i of doc.items as ServedItem[]) Object.assign(i, { value: "98" });
    };
    let down = true;
    host.answer = (path) =>
      down && path.includes("/archive/") ? new Response("", { status: 503 }) : undefined;
    const feed = followFeed(host.baseUrl, {
      fetch: host.fetch,
      retries: 0,
      state: { ...saved(first), poll: { cursor, etag: null }, store: new ItemStore().toJSON() },
    });
    expect((await feed.sync()).ok).toBe(false);
    down = false;
    const healed = await feed.sync();
    expect(healed.recovered.map((i) => i.verification.itemId)).toContain(correctionOf(test));
    expect(countOf(feed)).toBe("99");
  });

  for (const [how, edit, log] of [
    ["the wrong public key", { public_key: btoa("x".repeat(32)) }, 200],
    ["a validity that ended before", { valid_until: addDays(START, -1) }, 200],
    ["the wrong public key, and the log is down", { public_key: btoa("x".repeat(32)) }, 503],
  ] as [string, Record<string, string>, number][])
    it(`is not forgotten when it is pending and discovery once lists ${how}`, async () => {
      const test = await createTestFeed({ snapshots: 2 });
      const host = hostOf(test);
      const methodology = newMethodology(test);
      let down = false;
      host.answer = (path) =>
        down && path.includes("/log") ? new Response("", { status: log }) : methodology.serve(path);
      let feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0 });
      await feed.sync();
      methodology.down.add("new");
      await test.correct(START, METRIC, "99");
      expect(await feed.sync()).toMatchObject({ ok: false, pending: 1, rejected: 0 });
      // A state saved before keys were recorded: with them, another key is refused at once.
      const { keys, ...store } = saved(feed).store;
      expect(keys).toHaveLength(1);
      feed = followFeed(host.baseUrl, {
        fetch: host.fetch,
        retries: 0,
        state: { ...saved(feed), store },
      });
      down = log !== 200;
      host.edit = (_path, doc) => {
        for (const key of (doc.signing_keys ?? []) as object[]) Object.assign(key, edit);
      };
      expect((await feed.sync()).ok).toBe(false);
      down = false;
      host.edit = () => {};
      methodology.down.clear();
      feed = followFeed(host.baseUrl, { fetch: host.fetch, state: saved(feed) });
      expect(await feed.sync()).toMatchObject({ ok: true, blocked: [], pending: 0 });
      expect(countOf(feed)).toBe("99");
      expect(feed.toJSON().poll?.unresolved).toBeUndefined();
    });

  for (const again of [false, true])
    it(`is not forgotten when it is rejected under a wrong key and its methodology then is down${again ? ", served again" : ""}`, async () => {
      const test = await createTestFeed({ snapshots: 2 });
      const host = hostOf(test);
      let feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0 });
      const resume = () => {
        feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0, state: saved(feed) });
      };
      await feed.sync();
      await test.correct(START, METRIC, "99");
      const correction = test.items().find((i) => isCorrection(i.item_id));
      host.edit = (_path, doc) => {
        for (const key of (doc.signing_keys ?? []) as object[])
          Object.assign(key, { public_key: btoa("x".repeat(32)) });
      };
      // A state saved before keys were recorded: with them, another key is refused at once.
      const { keys: _, ...store } = saved(feed).store;
      const state = { ...saved(feed), store };
      feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0, state });
      expect(await feed.sync()).toMatchObject({ ok: false, rejected: 1 });
      if (again) await test.publish();
      host.edit = (path, doc) => {
        const items = doc.items as unknown[] | undefined;
        if (again && path.includes("/feed.json") && items?.length) items.push(correction);
      };
      host.answer = (path) =>
        path.includes("/methodology/") ? new Response("", { status: 503 }) : undefined;
      for (let i = 0; i < 2; i++) {
        resume();
        const held = await feed.sync();
        expect(held).toMatchObject({ ok: false, rejected: 1 });
        expect(held.blocked.join("\n")).toMatch(/could not read methodology .* HTTP 503/);
        expect(feed.toJSON().poll?.unresolved).toContain("2");
      }
      host.edit = () => {};
      host.answer = () => undefined;
      resume();
      expect(await feed.sync()).toMatchObject({ ok: true, blocked: [], rejected: 0 });
      expect(countOf(feed)).toBe("99");
      expect(feed.toJSON().poll?.unresolved).toBeUndefined();
    });

  it("is not forgotten when it is pending and the host shows a wrong key with an older log", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const old = await (await test.fetch(`${test.baseUrl}/${test.feedId}/log`)).text();
    await test.publish();
    await test.publish();
    let shown = "none";
    host.answer = (path) => {
      if (shown === "whole") return undefined;
      if (path.includes("/archive/") || (shown === "none" && path.endsWith("/log")))
        return new Response("", { status: 503 });
      return path.endsWith("/log") ? json(old) : undefined;
    };
    const published = test.items().length;
    let feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0 });
    expect(await feed.sync()).toMatchObject({ ok: false, pending: published });
    shown = "old";
    host.edit = (_path, doc) => {
      for (const key of (doc.signing_keys ?? []) as object[])
        Object.assign(key, { public_key: btoa("x".repeat(32)) });
    };
    const doubted = await feed.sync();
    expect(doubted.log?.ok).toBe(true);
    // The old log keeps the entries it lists unresolved; the items of the others wait.
    expect(doubted).toMatchObject({ ok: false, pending: published / 2, rejected: published / 2 });
    expect(doubted.blocked.join("\n")).toContain("signature: ");
    shown = "whole";
    host.edit = () => {};
    feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0, state: saved(feed) });
    expect(await feed.sync()).toMatchObject({ ok: true, blocked: [], pending: 0, rejected: 0 });
    expect(feed.items()).toHaveLength(published);
  });

  it("holds the feed back for a week at most when it is made up and its key is listed later", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    host.edit = (path, doc) => {
      const items = doc.items as CadfItem[] | undefined;
      const [real] = items ?? [];
      if (!path.includes("/feed.json") || !real) return;
      const forged = structuredClone(real);
      const { evidence, signature } = forged;
      if (!evidence.anchor || !signature) throw new Error("expected a served item");
      const metric = "example.com/made_up_count";
      Object.assign(forged, { metric, item_id: real.item_id.replace(real.metric, metric) });
      signature.key_id = "listed-later";
      Object.assign(evidence.anchor, {
        contract_id: `00${"ab".repeat(32)}`,
        tree_size: "1",
        leaf_index: "0",
      });
      evidence.anchor.inclusion_path = [];
      evidence.anchor.merkle_root = itemLeafHash(forged, evidence.anchor.leaf_salt);
      items?.push(forged);
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    expect(await feed.sync()).toMatchObject({ ok: false, pending: 1 });
    host.edit = (_path, doc) => {
      const keys = doc.signing_keys as object[] | undefined;
      keys?.push({ ...keys[0], key_id: "listed-later" });
    };
    expect(await feed.sync()).toMatchObject({ ok: false, pending: 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
      expect(await feed.sync()).toMatchObject({ ok: true, pending: 0, rejected: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not passed over while the items of its snapshot that were served are pending", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    const methodology = newMethodology(test);
    await test.publish();
    const hidden = test.items()[0]?.item_id ?? "";
    host.edit = hideItems((id) => id === hidden);
    let archive = 503;
    host.answer = (path) =>
      path.endsWith(`/archive/${START}`) && archive !== 200
        ? new Response("", { status: archive })
        : methodology.serve(path);
    methodology.down.add("old");
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0 });
    expect((await feed.sync()).ok).toBe(false);
    archive = 200;
    // The served items still wait for their methodology, and a newer day passes.
    await test.publish();
    expect(await feed.sync()).toMatchObject({ ok: false, unserved: [hidden] });
    methodology.down.clear();
    expect((await feed.sync()).ok).toBe(true);
    expect(feed.items().map((i) => i.item_id)).toContain(hidden);
  });

  it("is remembered with every other one, and all of them come back", async () => {
    const test = await createTestFeed({ snapshots: 40 });
    const host = hostOf(test);
    const isLeftOut = (i: CadfItem) => i.metric === METRIC && i.as_of < "2027-02-09T00:00:00Z";
    const hidden = new Set(
      test
        .items()
        .filter(isLeftOut)
        .map((i) => i.item_id),
    );
    const hide = hideItems((id) => hidden.has(id));
    host.edit = (path, doc) => {
      hide(path, doc);
      if (!path.includes("/archive/")) return;
      const [snapshot] = doc.snapshots as { items: { item_id: string; signature: Signed }[] }[];
      for (const { item_id: id, signature } of snapshot?.items ?? [])
        if (hidden.has(id)) signature.sig = broken(signature.sig);
    };
    // The other items of each snapshot verify, so only the state says what is missing.
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    for (let i = 0; i < 2; i++) expect((await feed.sync()).blocked).toHaveLength(39);
    expect(feed.items()).toHaveLength(39 * 5 + 6);
    host.edit = () => {};
    const healed = await feed.sync();
    expect(healed.ok).toBe(true);
    expect(new Set(healed.unserved)).toEqual(hidden);
    expect(feed.items()).toHaveLength(40 * 6);
  });

  it("keeps ok false until every one is back, when one sync does not read them all", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    await feed.sync();
    for (let i = 0; i < 40; i++) await test.publish();
    host.edit = editSnapshots(({ as_of, signature }) => {
      if (as_of >= "2027-01-03T00:00:00Z") signature.sig = broken(signature.sig);
    });
    expect((await feed.sync()).ok).toBe(false);
    host.edit = () => {};
    const some = await feed.sync();
    expect(feed.items().length).toBeLessThan(test.items().length);
    expect(some).toMatchObject({ ok: false, pending: 0 });
    expect(some.blocked.join("\n")).toMatch(/snapshot\(s\) are still missing/);
    expect(await feed.sync()).toMatchObject({ ok: true, blocked: [] });
    expect(feed.items()).toHaveLength(test.items().length);
  });

  it("keeps the state and an idle sync small when a host left out all of a long feed", async () => {
    const test = await createTestFeed({ snapshots: 60 });
    const newest = test.lastAsOf ?? "";
    const page = await test.fetch(`${test.baseUrl}/${test.feedId}/feed.json`);
    const doc = (await page.json()) as { items: CadfItem[] };
    doc.items = doc.items.filter((i) => i.as_of.startsWith(newest));
    const host = hostOf(test);
    host.answer = (path) => {
      if (path.endsWith("since=start")) return json(JSON.stringify(doc));
      return path.includes("/archive/") && !path.endsWith(newest)
        ? new Response("", { status: 404 })
        : undefined;
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    for (let i = 0; i < 3; i++) {
      host.log.length = 0;
      expect((await feed.sync()).ok).toBe(false);
      expect(feed.toJSON().poll?.unresolved).toHaveLength(25);
      expect(host.log.filter((p) => p.includes("/archive/")).length).toBeLessThanOrEqual(
        i === 0 ? 50 : 25,
      );
    }
    host.answer = () => undefined;
    for (let i = 0; i < 3; i++) await feed.sync();
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null, log: null });
    expect(feed.items()).toHaveLength(60 * 6);
  });

  it("adds nothing to the state per publication while a long feed is left out", async () => {
    const test = await createTestFeed({ snapshots: 40 });
    const newest = test.lastAsOf ?? "";
    const page = await test.fetch(`${test.baseUrl}/${test.feedId}/feed.json`);
    const doc = (await page.json()) as { items: CadfItem[] };
    doc.items = doc.items.filter((i) => i.as_of.startsWith(newest));
    const host = hostOf(test);
    host.answer = (path) => {
      if (path.endsWith("since=start")) return json(JSON.stringify(doc));
      return path.includes("/archive/") && path.slice(-20) < newest
        ? new Response("", { status: 404 })
        : undefined;
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    for (let i = 0; i < 5; i++) {
      expect((await feed.sync()).ok).toBe(false);
      expect(feed.toJSON().poll?.unresolved).toHaveLength(25);
      await test.publish();
    }
    host.answer = () => undefined;
    for (let i = 0; i < 3; i++) await feed.sync();
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null, log: null });
    expect(feed.items()).toHaveLength(45 * 6);
  });

  it("is not forgotten when the host then serves an older copy of its log", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0 });
    await feed.sync();
    const old = await (await test.fetch(`${test.baseUrl}/${test.feedId}/log`)).text();
    await test.correct(START, METRIC, "99");
    await test.publish();
    host.edit = hideItems(isCorrection);
    let shown = "whole";
    host.answer = (path) => {
      if (path.endsWith(`/archive/${START}`)) return new Response("", { status: 503 });
      return shown === "old" && path.endsWith("/log") ? json(old) : undefined;
    };
    expect(await feed.sync()).toMatchObject({ ok: false, pending: 0 });
    // The log it read was recorded, and the old copy does not extend it.
    shown = "old";
    const held = await feed.sync();
    expect(held.log?.ok).toBe(false);
    expect(held.ok).toBe(false);
    host.answer = () => undefined;
    const healed = await feed.sync();
    expect(healed).toMatchObject({ ok: true, unserved: [correctionOf(test)] });
    expect(countOf(feed)).toBe("99");
    expect(feed.toJSON().poll?.unresolved).toBeUndefined();
  });

  it("is found when the walk stopped early and the rest of it was empty", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const host = hostOf(test);
    host.edit = (path, doc) => {
      if (!path.endsWith("since=start")) return;
      hideItems((id) => id.includes(START))(path, doc);
      doc.has_more = true;
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, maxPages: 1 });
    expect(await feed.sync()).toMatchObject({ complete: false, unserved: [] });
    const rest = await feed.sync();
    expect(rest).toMatchObject({ complete: true, items: [], ok: true });
    expect(rest.unserved).toHaveLength(6);
    expect(feed.items()).toHaveLength(18);
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null, log: null });
  });

  it("is not reported when the pages served it before, however the host failed", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    const methodology = newMethodology(test);
    await test.publish();
    let failing = true;
    // Each methodology read fails until an archive was read in the same sync.
    host.answer = (path) => {
      if (path.endsWith("/archive/2027-01-02T00:00:00Z")) {
        methodology.down.clear();
        if (failing) return new Response("", { status: 503 });
      }
      return methodology.serve(path);
    };
    methodology.down.add("old");
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, retries: 0, concurrency: 1 });
    expect(await feed.sync()).toMatchObject({ ok: false, pending: 12, unserved: [] });
    failing = false;
    expect(await feed.sync()).toMatchObject({ ok: true, pending: 0, unserved: [] });
    expect(feed.items()).toHaveLength(12);
  });
});

describe("a snapshot of the recorded log the pages do not serve", () => {
  async function withheldNewest(ledger: boolean) {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const options = { fetch: host.fetch, ...(ledger ? { ledger: ledgerOf(test) } : {}) };
    const feed = followFeed(host.baseUrl, options);
    await feed.sync();
    await test.publish();
    await test.correct(START, METRIC, "99");
    host.edit = hideItems(isCorrection);
    return { test, host, options, feed };
  }

  for (const withLedger of [true, false])
    it(`is stale when it is the newest, ${withLedger ? "with" : "without"} a ledger`, async () => {
      const { test, host, options, feed } = await withheldNewest(withLedger);
      expect(sizes(await feed.sync())).toEqual(["4"]);
      const resumed = followFeed(host.baseUrl, { ...options, state: saved(feed) });
      host.log.length = 0;
      for (const f of [feed, feed, resumed]) {
        const idle = await f.sync();
        expect(idle).toMatchObject({ items: [], blocked: [] });
        expect(idle.stale).toBe(
          "the log this reader recorded has 4 entries, and the feed's pages have not served a valid item of entry 3",
        );
        expect(f.problems()).toEqual([`stale: ${idle.stale}`]);
      }
      // It costs no request.
      expect(host.log.filter((p) => p.includes("/log") || p.includes("/archive/"))).toEqual([]);
      // Another snapshot moves the pages past it: it is applied.
      await test.publish();
      const next = await feed.sync();
      expect(next.unserved).toEqual([correctionOf(test)]);
      expect(countOf(feed)).toBe("99");
      expect(await feed.sync()).toMatchObject({ ok: true, stale: null });
    });

  it("is not stale once the pages serve it", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, ledger: ledgerOf(test) });
    await feed.sync();
    await test.publish();
    // The pages settle: they answer as they did before the correction, and the log does not.
    const settling = new Map<string, Response>();
    for (let since = feed.toJSON().poll?.cursor; since !== undefined; ) {
      const path = `/${test.feedId}/feed.json?since=${since}`;
      const page = await test.fetch(`${test.baseUrl}${path}`);
      settling.set(path, page.clone());
      const { next } = (await page.json()) as { next: string };
      since = next === since ? undefined : next;
    }
    await test.correct(START, METRIC, "99");
    host.answer = (path) => settling.get(path)?.clone();
    expect(sizes(await feed.sync())).toEqual(["4"]);
    expect(await feed.sync()).toMatchObject({ ok: true, unserved: [], stale: expect.any(String) });
    host.answer = () => undefined;
    expect(await feed.sync()).toMatchObject({ ok: true, unserved: [], recovered: [] });
    expect((await feed.sync()).stale).toBeNull();
    expect(countOf(feed)).toBe("99");
  });

  it("is not stale when the archive gave it", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    host.answer = async (path) => {
      if (path.includes("/archive/") && test.items().length === 12)
        await test.correct(START, METRIC, "99");
      return undefined;
    };
    host.edit = hideItems(isCorrection);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch, ledger: ledgerOf(test) });
    expect(sizes(await feed.sync())).toEqual(["3"]);
    expect(countOf(feed)).toBe("99");
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null, unserved: [] });
  });

  it("is not stale when each of its items was served and failed for good", async () => {
    const test = await createTestFeed({ snapshots: 2, ...QUARTER });
    const host = hostOf(test);
    host.edit = await signedTooEarly(test, START);
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    expect(await feed.sync()).toMatchObject({ ok: true, rejected: 6, unserved: [] });
    expect(sizes(await feed.sync())).toEqual(["2"]);
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null, log: null });
  });

  it("is done with when the publisher signed bytes that fail for good, and named when left out", async () => {
    const test = await createTestFeed({ snapshots: 3, ...QUARTER });
    const host = hostOf(test);
    const bad = await signedTooEarly(test, START);
    host.edit = (path, doc) => {
      bad(path, doc);
      hideItems((id) => id.includes(START))(path, doc);
    };
    const feed = followFeed(host.baseUrl, { fetch: host.fetch });
    const first = await feed.sync();
    expect(first).toMatchObject({ ok: true, blocked: [], rejected: 6, recovered: [] });
    expect(first.unserved).toHaveLength(6);
    expect(feed.toJSON().poll?.unresolved).toBeUndefined();
    expect(await feed.sync()).toMatchObject({ ok: true, unserved: [], stale: null, log: null });
  });

  it("says nothing about a state saved without a comparison, by 0.14", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const feed = followFeed(test.baseUrl, { fetch: test.fetch });
    await feed.sync();
    const state = saved(feed);
    const { compared: _, ...poll } = state.poll ?? { cursor: "", etag: null };
    const old = followFeed(test.baseUrl, { fetch: test.fetch, state: { ...state, poll } });
    for (let i = 0; i < 2; i++) expect(await old.sync()).toMatchObject({ ok: true, stale: null });
  });

  it("holds every sync back while its archive cannot be read, once the pages moved past it", async () => {
    const test = await createTestFeed({ snapshots: 26 });
    await test.correct(START, METRIC, "99");
    const host = hostOf(test);
    const hidden = "2027-01-26T00:00:00Z";
    host.edit = hideItems((id) => id.includes(hidden));
    let lost = true;
    host.answer = (path) =>
      lost && path.endsWith(`/archive/${hidden}`) ? new Response("", { status: 404 }) : undefined;
    let feed = followFeed(host.baseUrl, { fetch: host.fetch });
    for (let i = 0; i < 4; i++) {
      const result = await feed.sync();
      expect(result.ok).toBe(false);
      expect(result.blocked.join("\n")).toContain(`archive ${hidden}: `);
      feed = followFeed(host.baseUrl, { fetch: host.fetch, state: saved(feed) });
    }
    lost = false;
    const healed = await feed.sync();
    expect(healed.ok).toBe(true);
    expect(healed.unserved).toHaveLength(6);
    expect(feed.items()).toHaveLength(26 * 6);
    // Settled: nothing is read again.
    host.log.length = 0;
    expect(await feed.sync()).toMatchObject({ ok: true, stale: null, log: null });
    expect(host.log.filter((p) => p.includes("/log") || p.includes("/archive/"))).toEqual([]);
  });
});
