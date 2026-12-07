import { describe, expect, it } from "vitest";
import { BASE, fakePublisher } from "../../test/consumer/publisher";
import { ConsumerSession } from "../src/lib/session";
import { feedStatus } from "../src/lib/status";

describe("feedStatus", () => {
  it("says verified only when the store holds nothing unverified or in conflict", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, null, pub.fetch);
    expect(feedStatus(null, false).label).toBe("Verification");
    expect(feedStatus(session, true).label).toBe("Verifying…");
    await session.run("first");
    expect(feedStatus(session, false)).toEqual({ color: "teal", label: "6 items verified" });
  });

  it("keeps reporting items that never verified on a later poll", async () => {
    const pub = fakePublisher();
    pub.model.failPaths.add("/example-equity/archive/2026-12-31");
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    await session.run("again");
    expect(feedStatus(session, false)).toEqual({ color: "red", label: "6 items not verified" });
    pub.model.failPaths.clear();
    await session.run("again");
    expect(feedStatus(session, false).color).toBe("teal");
  });

  it("keeps reporting an unreadable item after a poll that brings nothing new", async () => {
    const pub = fakePublisher();
    const first = pub.model.items[0];
    if (!first) throw new Error("no items");
    const { item_id: _, ...noId } = first;
    pub.model.items[0] = noId as typeof first;
    const session = new ConsumerSession(BASE, null, pub.fetch);
    const run = await session.run("first");
    expect(run.counts.invalid).toBe(1);
    const quiet = await session.run("again");
    expect(quiet.counts.invalid).toBe(0);
    expect(feedStatus(session, false)).toEqual({
      color: "red",
      label: "Unreadable items received",
    });
  });

  it("keeps reporting a tampered copy after a poll that brings nothing new", async () => {
    const pub = fakePublisher();
    const session = new ConsumerSession(BASE, null, pub.fetch);
    await session.run("first");
    const first = pub.model.items[0];
    if (!first) throw new Error("no items");
    pub.model.items[0] = { ...first, value: "999" };
    await session.run("replay");
    const quiet = await session.run("again");
    expect(quiet.counts.conflicts).toBe(0);
    expect(session.store.conflicts().size).toBe(0);
    // The other bytes fail their signature: the copy is held as rejected, beside the verified one.
    expect(feedStatus(session, false)).toEqual({ color: "red", label: "1 item not verified" });
  });
});
