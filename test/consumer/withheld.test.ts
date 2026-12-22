/**
 * What a host cannot make the consumer forget: the log it showed first, when
 * it later shows another history.
 */
import { describe, expect, it } from "vitest";
import { type FollowEvent, followFeed, type SyncResult } from "../../src/consumer/index.js";
import type { CadfItem } from "../../src/core/types.js";
import { createTestFeed, type TestFeed } from "../../src/testing/index.js";
import { hostOf, ledgerOf } from "../helpers/host.js";

const METRIC = "example.com/companies_onboarded_count";
const START = "2026-12-31";
const json = (text: string) =>
  new Response(text, { headers: { "content-type": "application/json" } });
const sizes = (result: SyncResult) => result.heads.map((h) => h.size);

describe("a log read again during a sync", () => {
  /** Two histories under one key: the second corrects its first day, and goes on `more` days. */
  async function fork() {
    const first = await createTestFeed({ days: 30 });
    const second = await createTestFeed({ days: 1 });
    await second.correct(START, METRIC, "99");
    for (let i = 0; i < 28; i++) await second.publishDay();
    const logUrl = `${first.baseUrl}/${first.feedId}/log`;
    const short = await (await second.fetch(logUrl)).text();
    await second.publishDay();
    await second.publishDay();
    return { first, second, short };
  }

  /** Serves the first history, and the second one from its 25th date on. */
  function forkedHost(
    { first, second }: Awaited<ReturnType<typeof fork>>,
    log: (read: number) => Response | undefined,
  ) {
    const late = (date: string) => date >= "2027-01-24";
    const host = hostOf(first);
    let reads = 0;
    host.answer = async (path) => {
      const url = `${first.baseUrl}${path}`;
      if (path.endsWith("/log")) return log(++reads) ?? second.fetch(url);
      if (path.includes("/archive/") && late(path.slice(-10))) return second.fetch(url);
      if (!path.endsWith("/feed.json?since=start")) return undefined;
      const page = (await (await first.fetch(url)).json()) as { items: CadfItem[] };
      const of = (test: TestFeed, wanted: boolean) =>
        test.items().filter((i) => late(i.as_of.slice(0, 10)) === wanted);
      const end = (await (await second.fetch(url.replace("since=start", ""))).json()) as object;
      return json(
        JSON.stringify({
          ...page,
          ...("next" in end ? { next: end.next } : {}),
          has_more: false,
          supersessions: [],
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

    await second.publishDay();
    host.answer = (path) => second.fetch(`${host.baseUrl}${path}`);
    const next = await feed.sync();
    expect(next.ok).toBe(false);
    expect(next.heads).toEqual(result.heads);
  });

  it("must extend one the ledger showed as archived too", async () => {
    const first = await createTestFeed({ days: 2 });
    const second = await createTestFeed({ days: 1 });
    await second.correct(START, METRIC, "99");
    const logUrl = `${first.baseUrl}/${first.feedId}/log`;
    const own = await (await first.fetch(logUrl)).text();
    const short = await (await second.fetch(logUrl)).text();
    await second.publishDay();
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
    const test = await createTestFeed({ days: 2 });
    const host = hostOf(test);
    const old = await (await test.fetch(`${test.baseUrl}/${test.feedId}/log`)).text();
    await test.publishDay();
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
