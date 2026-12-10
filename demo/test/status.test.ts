import { describe, expect, it } from "vitest";
import { BASE, fakePublisher } from "../../test/consumer/publisher";
import { ConsumerSession } from "../src/lib/session";
import { storeStatus } from "../src/lib/status";

// The status reads what the store holds, so a later poll that brings nothing
// new never turns an earlier failure green.
describe("storeStatus", () => {
  it("is ok only when every stored item passed", async () => {
    const session = new ConsumerSession(BASE, null, fakePublisher().fetch);
    await session.run("first");
    // Eight items, one a correction of another: seven values to use.
    expect(storeStatus(session)).toEqual({ tone: "ok", count: 7 });
  });

  it("keeps reporting items whose archive failed on a later poll", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2026-12-31");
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
