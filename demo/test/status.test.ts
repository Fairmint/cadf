import { createTestFeed } from "@fairmint/cadf/testing";
import { describe, expect, it } from "vitest";
import { BASE, fakePublisher } from "../../test/consumer/publisher";
import { ConsumerSession } from "../src/lib/session";
import { storeStatus, syncNotice } from "../src/lib/status";

// The status reads what the store holds, so a later poll that brings nothing
// new never turns an earlier failure green.
describe("storeStatus", () => {
  it("is ok only when every stored item passed", async () => {
    const session = new ConsumerSession(BASE, null, fakePublisher().fetch);
    await session.run("first");
    // Eight items, one a correction of another: seven values to use.
    expect(storeStatus(session)).toEqual({ tone: "ok", count: 7 });
  });

  it("is neutral for a feed that has published nothing", async () => {
    const feed = await createTestFeed({ snapshots: 0 });
    const session = new ConsumerSession(feed.baseUrl, null, feed.fetch);
    expect((await session.run("first")).outcome).toBe("ok");
    expect(storeStatus(session)).toEqual({ tone: "empty" });
    expect(syncNotice(session)).toBeNull();
  });

  it("keeps reporting items whose archive failed on a later poll", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2027-01-01T00:00:00Z");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    await session.run("again");
    expect(storeStatus(session).tone).toBe("fail");
    pub.model.failPaths.clear();
    await session.run("again");
    expect(storeStatus(session).tone).toBe("ok");
  });

  it("keeps reporting an unreadable item after a poll that brings nothing new", async () => {
    const pub = fakePublisher();
    const first = pub.model.items[0];
    if (!first) throw new Error("no items");
    const { item_id: _, ...noId } = first;
    pub.model.items[0] = noId as typeof first;
    const session = new ConsumerSession(BASE, null, pub.fetch);
    expect((await session.run("first")).counts.invalid).toBe(1);
    expect((await session.run("again")).counts.invalid).toBe(0);
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 1 });
  });

  it("warns while a date's archive failed on a snapshot no item binds to", async () => {
    const session = new ConsumerSession(BASE, null, fakePublisher().fetch);
    await session.run("first");
    const [date, archive] = [...session.archives][0] ?? [];
    if (!date || !archive) throw new Error("no archive");
    session.archives.set(date, { ...archive, ok: false });
    await session.run("again");
    expect(storeStatus(session).tone).toBe("warn");
  });

  it("keeps reporting a tampered copy after a poll that brings nothing new", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    const first = pub.model.items[0];
    if (!first) throw new Error("no items");
    pub.model.items[0] = { ...first, value: "999" };
    await session.run("replay");
    expect((await session.run("again")).counts.conflicts).toBe(0);
    // The other bytes fail their signature: the copy is held as rejected, beside the verified one.
    expect(session.store.conflicts().size).toBe(0);
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 1 });
  });
});

describe("syncNotice", () => {
  it("says nothing when nothing is held back", async () => {
    const session = new ConsumerSession(BASE, null, fakePublisher().fetch);
    expect(syncNotice(session)).toBeNull();
    await session.run("first");
    expect(syncNotice(session)).toBeNull();
  });

  it("names the reason values are held back once, until a later poll settles it", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2027-01-01T00:00:00Z");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const run = await session.run("first");
    const notice = syncNotice(session);
    expect(notice?.title).toBe("Some values are held back");
    expect(notice?.text).toContain("8 items could not be checked in full yet");
    expect(notice?.reasons.filter((r) => r.includes("archive/2027-01-01T00:00:00Z"))).toHaveLength(
      1,
    );
    const store = run.steps.find((s) => s.id === "store");
    expect(
      store?.details.some((d) => d.startsWith("Held back: archive 2027-01-01T00:00:00Z")),
    ).toBe(true);
    pub.model.failPaths.clear();
    await session.run("again");
    expect(syncNotice(session)).toBeNull();
  });

  it("reports items the pages left out, and keeps a warning after a quiet poll", async () => {
    const feed = await createTestFeed({ snapshots: 3 });
    const [hidden] = feed.items().filter((i) => i.as_of.startsWith("2027-01-01"));
    if (!hidden) throw new Error("no items");
    // A host that leaves one item out of its pages; its archive still holds it.
    const session = new ConsumerSession(feed.baseUrl, null, async (url, init) => {
      const response = await feed.fetch(url, init);
      if (!url.includes("since=") || response.status !== 200) return response;
      const page = (await response.json()) as { items: { item_id: string }[] };
      const items = page.items.filter((i) => i.item_id !== hidden.item_id);
      return new Response(JSON.stringify({ ...page, items }), response);
    });
    expect((await session.run("first")).outcome).toBe("warn");
    await session.run("again");
    expect(session.effectiveIds().has(hidden.item_id)).toBe(true);
    expect(storeStatus(session)).toEqual({ tone: "warn" });
    expect(syncNotice(session)).toMatchObject({
      title: "The feed left items out",
      reasons: [hidden.item_id],
    });
  });

  it("says when the pages lag behind the log, until they catch up", async () => {
    const feed = await createTestFeed({ snapshots: 2 });
    let withheld = true;
    const session = new ConsumerSession(feed.baseUrl, null, async (url, init) => {
      const response = await feed.fetch(url, init);
      if (!withheld || !url.includes("since=") || response.status !== 200) return response;
      const page = (await response.json()) as { items: { item_id: string }[] };
      const items = page.items.filter((i) => !i.item_id.endsWith(":r2"));
      return new Response(JSON.stringify({ ...page, items, supersessions: [] }), response);
    });
    await session.run("first");
    await feed.publish();
    await feed.correct("2027-01-01T00:00:00Z", "example.com/issuers_count", "99");
    await session.run("again");
    await session.run("again");
    expect(syncNotice(session)?.title).toBe("The feed's pages are behind");
    withheld = false;
    await feed.publish();
    await session.run("again");
    await session.run("again");
    expect(syncNotice(session)?.title).toBe("The feed left items out");
    expect(session.sync?.stale).toBeNull();
  });

  it("shows an item left out whose methodology cannot be read, and follows it", async () => {
    const pub = fakePublisher();
    const hidden = pub.model.items[1]?.item_id;
    const session = new ConsumerSession(BASE, null, async (url, init) => {
      const response = await pub.fetch(url, init);
      if (!url.includes("since=") || response.status !== 200) return response;
      const page = JSON.parse(await response.text()) as { items: { item_id: string }[] };
      const items = page.items.filter((i) => i.item_id !== hidden);
      const text = JSON.stringify({ ...page, items });
      return { status: 200, headers: response.headers, text: async () => text };
    });
    pub.model.failPaths.add("/methodology/example-equity-0.1");
    await session.run("first");
    expect([...session.unserved]).toEqual([hidden]);
    const left = () =>
      session.records.filter((r) => r.raw.item_id === hidden).map((r) => r.verification.ok);
    expect(left()).toEqual([false]);
    pub.model.failPaths.clear();
    await session.run("again");
    expect(left()).toEqual([true]);
  });
});
