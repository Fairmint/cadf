import type { JsonObject } from "@fairmint/cadf/consumer";
import { createTestFeed } from "@fairmint/cadf/testing";
import { describe, expect, it } from "vitest";
import { BASE, example, fakePublisher, resign } from "../../test/consumer/publisher";
import { buildSeries, pointProblems } from "../src/lib/series";
import { ConsumerSession, checkCoverage, cursorKey, passSummary } from "../src/lib/session";
import { storeStatus } from "../src/lib/status";

const CORRECTION = "example-equity:example.com/companies_onboarded_count:all:2026-12-31:r2";

describe("ConsumerSession", () => {
  it("runs every step of a first poll from start and verifies every item", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const updates: string[] = [];
    const run = await session.run("first", (steps) => {
      const running = steps.find((s) => s.status === "running");
      if (running) updates.push(running.id);
    });
    expect(run.outcome).toBe("ok");
    expect(run.steps.map((s) => [s.id, s.status])).toEqual([
      ["discovery", "ok"],
      ["keys", "ok"],
      ["poll", "ok"],
      ["verify", "ok"],
      ["archive", "ok"],
      ["store", "ok"],
      ["cursor", "ok"],
    ]);
    expect(updates).toEqual(["discovery", "keys", "poll", "verify", "archive", "store", "cursor"]);
    expect(run.counts).toMatchObject({
      received: 8,
      added: 8,
      replays: 0,
      conflicts: 0,
      failed: 0,
    });
    // Each step lists the requests it made: the feed is walked from start, page by page.
    const poll = run.steps.find((s) => s.id === "poll");
    expect(poll?.requests.map((r) => new URL(r.url).search)).toEqual([
      "?since=start",
      "?since=i2",
      "?since=i4",
      "?since=i6",
    ]);
    const verify = run.steps.find((s) => s.id === "verify");
    expect(verify?.requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/methodology/example-equity-0.1",
    ]);
    const archive = run.steps.find((s) => s.id === "archive");
    expect(archive?.requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/example-equity/log",
      "/example-equity/archive/2026-12-31",
    ]);
    expect(session.state).toEqual({ cursor: "i8", etag: null, compared: "2" });
    // The correction replaces the item it corrects.
    expect(session.effectiveIds().has(CORRECTION)).toBe(true);
    expect(session.effectiveIds().has(CORRECTION.replace(/:r2$/, ""))).toBe(false);
    expect(session.effectiveIds().size).toBe(7);
    const cursor = run.steps.find((s) => s.id === "cursor");
    expect(cursor?.details[0]).toContain(cursorKey(BASE, "example-equity"));
  });

  it("warns about a page supersession no signed correction backs, and retires nothing", async () => {
    const pub = fakePublisher();
    const target = pub.model.items[0]?.item_id as string;
    const unsigned = `${target}:r9`;
    pub.model.extraSupersessions = [{ item_id: target, replaced_by: unsigned }];
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const run = await session.run("first");
    expect(run.outcome).toBe("warn");
    const store = run.steps.find((s) => s.id === "store");
    expect(store?.status).toBe("warn");
    expect(store?.summary).toContain("1 unconfirmed supersession");
    expect(
      store?.details.some((d) => d.startsWith(`UNCONFIRMED supersession: the page says ${target}`)),
    ).toBe(true);
    // The signed correction's own supersession is confirmed.
    expect(
      store?.details.some((d) => d.includes("confirmed by the correction's signed replaces")),
    ).toBe(true);
    // The unsigned entry retires nothing.
    expect(session.effectiveIds().has(target)).toBe(true);
    expect(session.store.unconfirmedSupersessions()).toEqual([
      { item_id: target, replaced_by: unsigned },
    ]);
    expect(storeStatus(session)).toEqual({ tone: "warn" });
  });

  it("checks the history log with the archive and keeps its head for the next run", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const run = await session.run("first");
    const archive = run.steps.find((s) => s.id === "archive");
    expect(archive?.details[0]).toMatch(/^History log: ok, 2 entries rebuild to the root of head /);
    expect(session.heads.map((h) => h.size)).toEqual(["2"]);
  });

  it("says in the archive step when the log's head was not recorded", async () => {
    const pub = fakePublisher();
    const [first, ...rest] = pub.model.items;
    if (!first) throw new Error("no items");
    const evidence = first.evidence as JsonObject;
    const anchor = evidence.anchor as JsonObject;
    pub.model.items = [
      await resign({
        ...first,
        evidence: { ...evidence, anchor: { ...anchor, contract_id: `00${"ab".repeat(32)}` } },
      }),
      ...rest,
    ];
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const run = await session.run("first");
    const archive = run.steps.find((s) => s.id === "archive");
    expect(archive?.details[0]).toMatch(
      new RegExp(
        `^History log: head NOT recorded, so every item checked stays pending: ${first.item_id} did not bind to its snapshot\\. The 2 entries rebuild`,
      ),
    );
    expect(session.heads).toEqual([]);
  });

  it("says so too when only the dates at the end of a long read were not accepted", async () => {
    // A long read is accepted 24 dates at a time: the first items stored are fine here.
    const feed = await createTestFeed({ days: 25 });
    const last = feed.items().at(-1);
    if (!last) throw new Error("no items");
    feed.tamper(last.item_id);
    const session = new ConsumerSession(feed.baseUrl, null, feed.fetch);
    const run = await session.run("first");
    expect(run.steps.find((s) => s.id === "archive")?.summary).toBe(
      "The log's head was not recorded; 1 of 25 dates failed",
    );
  });

  it("fails the archive step and holds every item when the log cannot be read", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/log");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const run = await session.run("first");
    const archive = run.steps.find((s) => s.id === "archive");
    expect(archive?.status).toBe("fail");
    expect(archive?.summary).toMatch(/^The history log failed/);
    expect(session.effectiveIds().size).toBe(0);
  });

  it("polls again from the stored cursor, then answers 304 with the stored ETag", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, "example-equity", pub.fetch);
    await session.run("first");
    pub.log.length = 0;
    const again = await session.run("again");
    expect(pub.log).toContain("/example-equity/feed.json?since=i8");
    expect(again.counts.received).toBe(0);
    expect(session.state?.etag).toMatch(/^"[0-9a-f]{64}"$/);
    pub.log.length = 0;
    const idle = await session.run("again");
    expect(pub.log).toContain("/example-equity/feed.json?since=i8 (If-None-Match)");
    expect(idle.steps.find((s) => s.id === "poll")?.summary).toContain("304");
  });

  it("says why no ETag was stored when the response did not expose one", async () => {
    const pub = fakePublisher();
    pub.model.exposeEtag = false;
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    const again = await session.run("again");
    expect(session.state?.etag).toBeNull();
    const details = again.steps.find((s) => s.id === "poll")?.details.join(" ") ?? "";
    expect(details).toContain("Access-Control-Expose-Headers");
  });

  it("skips replays when the feed is read from start into the same store", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    const replay = await session.run("replay");
    expect(replay.counts).toMatchObject({ received: 8, added: 0, replays: 8, conflicts: 0 });
    expect(session.records).toHaveLength(8);
  });

  it("keeps a tampered copy of an id beside the verified one, and keeps using the verified one", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    const first = pub.model.items[0];
    if (!first) throw new Error("no items");
    pub.model.items[0] = { ...first, value: "999" };
    const replay = await session.run("replay");
    // Its own signature fails, so it proves nothing about the publisher: not a conflict.
    expect(replay.counts.conflicts).toBe(0);
    expect(replay.counts.failed).toBe(1);
    const id = String(first.item_id);
    expect(session.store.conflicts().has(id)).toBe(false);
    expect(session.effectiveIds().has(id)).toBe(true);
    expect(session.records.filter((r) => r.raw.item_id === id).map((r) => r.key)).toEqual([
      id,
      `${id}#2`,
    ]);
    // The chart keeps the verified copy; the status still reports the tampered one.
    const point = buildSeries(session.records, session.effectiveCopies(), session.methodologyDocs)
      .flatMap((s) => s.points)
      .find((p) => p.item.item_id === id);
    if (!point) throw new Error("the value is not charted");
    expect(point.effective).toBe(true);
    expect(point.copies.map((raw) => raw.value)).toEqual([first.value, "999"]);
    expect(pointProblems(point)).toEqual([]);
    // A later poll does not hide it: the status reads the store, not the last run.
    const again = await session.run("again");
    expect(again.counts).toMatchObject({ received: 0, rechecked: 0 });
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 1 });
  });

  it("fails the verify step for a tampered item, and uses the archive's genuine copy instead", async () => {
    const pub = fakePublisher();
    const first = pub.model.items[0];
    if (!first) throw new Error("no items");
    pub.model.items[0] = { ...first, value: "1" };
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const run = await session.run("first");
    expect(run.steps.find((s) => s.id === "verify")?.status).toBe("fail");
    expect(run.counts.failed).toBe(1);
    expect(session.store.items().find((i) => i.item_id === first.item_id)?.value).toBe(first.value);
    // The failed copy stays on the chart beside the genuine one instead of vanishing.
    const points = buildSeries(
      session.records,
      session.effectiveCopies(),
      session.methodologyDocs,
    ).flatMap((s) => s.points);
    const point = points.find((p) => p.item.item_id === first.item_id);
    expect(point?.copies.map((raw) => raw.value)).toEqual(["1", first.value]);
    expect(point?.effective).toBe(true);
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 1 });
  });

  it("stops at discovery when the base URL serves none, and keeps the cursor", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession("https://other.example.com", null, pub.fetch);
    const run = await session.run("first");
    expect(run.outcome).toBe("fail");
    expect(run.steps[0]?.status).toBe("fail");
    expect(run.steps.slice(1).every((s) => s.status === "skipped")).toBe(true);
    expect(session.state).toBeNull();
  });

  it("asks for a feed when discovery lists several and none was named", async () => {
    const pub = fakePublisher();
    const discovery = example("discovery.json");
    const feeds = discovery.feeds as object[];
    const second = { ...(feeds[0] as object), feed_id: "example-other" };
    const fetch: typeof pub.fetch = async (url, init) => {
      if (url.endsWith("/.well-known/canton-asset-feed.json"))
        return {
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ ...discovery, feeds: [...feeds, second] }),
        };
      return pub.fetch(url, init);
    };
    const session = new ConsumerSession(BASE, null, fetch);
    const run = await session.run("first");
    expect(run.outcome).toBe("pick-feed");
    expect(session.discovery?.document.feeds.map((f) => f.feed_id)).toEqual([
      "example-equity",
      "example-other",
    ]);
  });

  it("charts the stored items: one series per metric, the correction winning its date", async () => {
    const session = new ConsumerSession(BASE, null, fakePublisher().fetch);
    await session.run("first");
    expect(session.records.every((r) => r.archiveChecked && r.archiveProblems.length === 0)).toBe(
      true,
    );
    const series = buildSeries(session.records, session.effectiveCopies(), session.methodologyDocs);
    const points = series.flatMap((s) => s.points);
    // The corrected item and its correction share a date: the correction stands for it.
    expect(points).toHaveLength(session.effectiveIds().size);
    expect(points.every((p) => p.effective)).toBe(true);
    expect(points.map((p) => p.item.item_id)).toContain(CORRECTION);
    for (const s of series) {
      const [point] = s.points;
      expect(s.points).toHaveLength(1);
      // A point's value date is the snapshot's day. A flow's is the last day of its period, so a
      // held flow keeps that of its last release (SPEC 4.4).
      const end = point?.item.period_end;
      const valueAsOf =
        end === undefined
          ? "2026-12-31"
          : new Date(Date.parse(end) - 86_400_000).toISOString().slice(0, 10);
      expect(point?.item.release.value_as_of).toBe(valueAsOf);
    }
    expect(storeStatus(session)).toEqual({ tone: "ok", count: 7 });
  });

  it("does not say verified while the feed serves an item the store cannot take", async () => {
    const pub = fakePublisher();
    const { item_id: _dropped, ...noId } = pub.model.items[0] as JsonObject;
    pub.model.items.push(noId);
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    expect(session.runs.at(-1)?.counts.invalid).toBe(1);
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 1 });
    // A later poll does not fetch it again; the status stays red.
    await session.run("again");
    expect(session.runs.at(-1)?.counts.invalid).toBe(0);
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 1 });
  });

  it("updates the record when a replay re-verifies a copy that failed on a network error", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/methodology/example-equity-0.1");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const first = await session.run("first");
    expect(first.counts.failed).toBe(8);
    expect(session.effectiveIds().size).toBe(0);
    expect(session.records.every((r) => !r.verification.ok)).toBe(true);
    pub.model.failPaths.clear();
    const again = await session.run("replay");
    expect(again.counts).toMatchObject({
      received: 8,
      added: 0,
      replays: 8,
      failed: 0,
      rechecked: 8,
      upgraded: 8,
    });
    expect(again.outcome).toBe("ok");
    expect(session.store.pending()).toHaveLength(0);
    const store = again.steps.find((s) => s.id === "store");
    expect(store?.summary).toContain("re-checked 8 held copies, 8 now verified");
    expect(store?.details.join("\n")).toContain("re-checked 8 held copies, 8 now verified");
    expect(session.effectiveIds().size).toBe(7);
    expect(session.records).toHaveLength(8);
    for (const r of session.records) {
      expect(r.verification.ok).toBe(true);
      expect(r.archiveProblems).toEqual([]);
      expect(r.archiveChecked).toBe(true);
    }
  });

  it("updates the record when a replay passes the methodology check but fails archive binding", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/methodology/example-equity-0.1");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    expect(session.records.every((r) => r.verification.checks.methodology.status === "fail")).toBe(
      true,
    );
    pub.model.failPaths.clear();
    pub.model.failPaths.add("/example-equity/archive/2026-12-31");
    const again = await session.run("replay");
    expect(again.counts).toMatchObject({ replays: 8, rechecked: 8, upgraded: 0 });
    expect(session.store.pending()).toHaveLength(8);
    expect(session.records).toHaveLength(8);
    for (const r of session.records) {
      // The latest check: the methodology passes now, the archive does not.
      expect(r.verification.ok).toBe(true);
      expect(r.verification.checks.methodology.status).toBe("pass");
      expect(r.archiveProblems.length).toBeGreaterThan(0);
      expect(r.archiveProblems.join(" ")).not.toMatch(/methodology/);
    }
  });

  it("updates the record when a replay still fails the same way", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2026-12-31");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    const before = session.records.map((r) => r.verification);
    const again = await session.run("replay");
    expect(again.counts).toMatchObject({ replays: 8, rechecked: 8, upgraded: 0 });
    expect(session.records).toHaveLength(8);
    for (const [k, r] of session.records.entries()) {
      // The record holds this run's check, not the first run's.
      expect(r.verification).not.toBe(before[k]);
      expect(r.verification.ok).toBe(true);
      expect(r.archiveProblems.length).toBeGreaterThan(0);
    }
  });

  it("re-checks held copies on 'poll again' after the methodology fetch failed", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/methodology/example-equity-0.1");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const first = await session.run("first");
    expect(first.counts.failed).toBe(8);
    expect(session.store.pending()).toHaveLength(8);
    expect(session.records.every((r) => !r.verification.ok)).toBe(true);
    // The cursor moved past every item: the next poll receives nothing new.
    expect(session.state?.cursor).toBe("i8");
    pub.model.failPaths.clear();
    const again = await session.run("again");
    expect(again.counts).toMatchObject({ received: 0, added: 0, rechecked: 8, upgraded: 8 });
    expect(again.outcome).toBe("ok");
    expect(session.store.pending()).toHaveLength(0);
    expect(session.effectiveIds().size).toBe(7);
    expect(session.records).toHaveLength(8);
    for (const r of session.records) {
      expect(r.verification.ok).toBe(true);
      expect(r.archiveProblems).toEqual([]);
      expect(r.archiveChecked).toBe(true);
      expect(r.run).toBe(1);
    }
    expect(session.methodologyDocs.get(`${BASE}/methodology/example-equity-0.1`)?.ok).toBe(true);
    const verify = again.steps.find((s) => s.id === "verify");
    expect(verify?.status).toBe("ok");
    expect(verify?.summary).toContain("8 held copies re-checked");
    const archive = again.steps.find((s) => s.id === "archive");
    expect(archive?.status).toBe("ok");
    expect(archive?.requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/example-equity/log",
      "/example-equity/archive/2026-12-31",
    ]);
    const store = again.steps.find((s) => s.id === "store");
    expect(store?.summary).toContain("re-checked 8 held copies, 8 now verified");
    // Nothing left to re-check: a third poll checks no copy again.
    const third = await session.run("again");
    expect(third.counts).toMatchObject({ rechecked: 0, upgraded: 0 });
    expect(third.steps.find((s) => s.id === "verify")?.status).toBe("skipped");
  });

  it("re-checks held copies on 'poll again' after the archive fetch failed", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2026-12-31");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const first = await session.run("first");
    expect(first.counts.failed).toBe(8);
    expect(session.effectiveIds().size).toBe(0);
    expect(session.records.every((r) => r.archiveProblems.length > 0)).toBe(true);
    pub.model.failPaths.clear();
    const again = await session.run("again");
    expect(again.counts).toMatchObject({ received: 0, rechecked: 8, upgraded: 8 });
    expect(session.effectiveIds().size).toBe(7);
    for (const r of session.records) {
      expect(r.verification.ok).toBe(true);
      expect(r.archiveProblems).toEqual([]);
    }
    expect(session.archives.get("2026-12-31")?.ok).toBe(true);
    // The page's status reads the records: no archive failure is left on them.
    expect(storeStatus(session)).toEqual({ tone: "ok", count: 7 });
  });

  it("keeps a held copy unverified, with its latest check, while the fetch still fails", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2026-12-31");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    const again = await session.run("again");
    expect(again.counts).toMatchObject({ rechecked: 8, upgraded: 0 });
    expect(again.outcome).toBe("warn");
    const store = again.steps.find((s) => s.id === "store");
    expect(store?.status).toBe("warn");
    expect(store?.details.join(" ")).toContain("8 still unverified");
    expect(session.store.pending()).toHaveLength(8);
    expect(session.records).toHaveLength(8);
  });

  it("names a check that was skipped instead of saying every check passed", async () => {
    const session = new ConsumerSession(BASE, null, fakePublisher().fetch);
    await session.run("first");
    const all = session.records.map((r) => r.verification);
    expect(checkCoverage(all).notRun).toEqual([]);
    expect(storeStatus(session).tone).toBe("ok");
    expect(passSummary(all)).toMatchObject({ status: "ok" });
    const skipped = all.map((v) => ({
      ...v,
      checks: { ...v.checks, profile: { status: "skipped" as const, problems: [] } },
    }));
    expect(checkCoverage(skipped).notRun).toEqual(["profile"]);
    const summary = passSummary(skipped);
    expect(summary.status).toBe("warn");
    expect(summary.summary).toContain("not run on every item: profile");
    expect(summary.summary).not.toMatch(/Passed on all:.*profile/);
  });
  it("updates the record when the re-verifying replay has its members in another order", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/methodology/example-equity-0.1");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    pub.model.failPaths.clear();
    // Same canonical JSON, other member order: still a replay.
    pub.model.items = pub.model.items.map(
      (item) => Object.fromEntries(Object.entries(item).reverse()) as typeof item,
    );
    const again = await session.run("replay");
    expect(again.counts).toMatchObject({ added: 0, replays: 8, failed: 0 });
    expect(session.records).toHaveLength(8);
    for (const r of session.records) expect(r.verification.ok).toBe(true);
  });

  it("fails every item and its snapshot when the archive document itself fails", async () => {
    const pub = fakePublisher();
    const fetch: typeof pub.fetch = async (url, init) => {
      const r = await pub.fetch(url, init);
      if (!url.includes("/archive/")) return r;
      const body = JSON.parse(await r.text()) as Record<string, unknown>;
      const text = JSON.stringify({ ...body, feed_id: "example-other" });
      return { ...r, text: async () => text };
    };
    const session = new ConsumerSession(BASE, null, fetch);
    const run = await session.run("first");
    expect(run.counts.failed).toBe(8);
    expect(session.effectiveIds().size).toBe(0);
    for (const r of session.records)
      expect(r.archiveProblems.some((p) => p.includes("feed_id example-other"))).toBe(true);
    // Every value is still charted, marked as not usable, and the status says how many.
    const series = buildSeries(session.records, session.effectiveCopies(), session.methodologyDocs);
    expect(series.flatMap((s) => s.points).some((p) => p.effective)).toBe(false);
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 8 });
  });

  it("says the archive was not read, not that it lacks the declaration", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2026-12-31");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    expect(session.records.length).toBeGreaterThan(0);
    for (const r of session.records) {
      const text = r.archiveProblems.join(" ");
      expect(text).toContain("could not be checked");
      expect(text).not.toContain("does not list");
    }
    // The value's details say the same.
    const points = buildSeries(
      session.records,
      session.effectiveCopies(),
      session.methodologyDocs,
    ).flatMap((s) => s.points);
    expect(points.length).toBeGreaterThan(0);
    for (const p of points) expect(pointProblems(p).join("\n")).toContain("could not be checked");
  });
});
