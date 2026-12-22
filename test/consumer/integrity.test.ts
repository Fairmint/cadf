/**
 * Item ids across polls (SPEC.md 3.1): a replay is skipped, two verified
 * copies with different bytes under one id are a conflict and neither is
 * effective, and a copy that does not verify never displaces a verified one.
 * Synthetic vector data only.
 */
import { describe, expect, it } from "vitest";
import {
  type DiscoveryFeed,
  discover,
  ItemStore,
  type JsonObject,
  type PollState,
  selectFeed,
  syncFeed,
} from "../../src/consumer/index.js";
import {
  BASE,
  copy,
  equivocate,
  exampleItems,
  type FakePublisher,
  fakePublisher,
  resign,
} from "./publisher.js";

function first(): JsonObject {
  const [item] = exampleItems();
  if (!item) throw new Error("no items");
  return item;
}

/** One consumer step over a publisher serving exactly `items` from `start`. */
async function sync(items: JsonObject[], store: ItemStore, state: PollState | null = null) {
  const publisher: FakePublisher = fakePublisher(items);
  const discovery = await discover(BASE, { fetch: publisher.fetch });
  const feed: DiscoveryFeed = selectFeed(discovery);
  return syncFeed({ discovery, feed, store, state, fetch: publisher.fetch });
}

describe("the item store", () => {
  it("skips a replay of a held item", () => {
    const store = new ItemStore();
    expect(store.add(first(), { status: "verified" }).outcome).toBe("added");
    expect(store.add(copy(first()), { status: "verified" }).outcome).toBe("replay");
    expect(store.copiesOf(first().item_id as string)).toHaveLength(1);
    expect(store.effective()).toHaveLength(1);
  });

  it("flags a different item under a held id, keeps both copies, and never makes either effective", async () => {
    const store = new ItemStore();
    store.add(first(), { status: "verified" });
    const forged = await resign({ ...first(), value: "1" });
    const result = store.add(forged, { status: "verified" });
    expect(result).toEqual({
      outcome: "conflict",
      itemId: first().item_id,
      newlyConflicted: true,
      upgraded: false,
    });
    expect(store.copiesOf(first().item_id as string).map((c) => c.raw.value)).toEqual([
      first().value,
      "1",
    ]);
    expect(store.effective()).toEqual([]);
    // A third, different copy: still a conflict, not newly flagged.
    const third = store.add(await resign({ ...first(), value: "2" }), { status: "verified" });
    expect(third).toEqual({
      outcome: "conflict",
      itemId: first().item_id,
      newlyConflicted: false,
      upgraded: false,
    });
    // Each copy served again is a replay of a held copy.
    expect(store.add(copy(forged), { status: "verified" }).outcome).toBe("replay");
    expect(store.add(first(), { status: "verified" }).outcome).toBe("replay");
  });

  it("an item with no canonical form is held as rejected and blocks nothing", () => {
    const store = new ItemStore();
    // A JSON number has no CADF canonical form, so no check can pass it.
    const unhashable: JsonObject = { ...first(), note: 1 };
    expect(store.add(unhashable, { status: "verified" }).outcome).toBe("added");
    expect(store.copiesOf(first().item_id as string)[0]?.status).toBe("rejected");
    expect(store.add(copy(unhashable), { status: "pending" }).outcome).toBe("replay");
    expect(store.add(first(), { status: "verified" }).outcome).toBe("added");
    expect(store.effective().map((c) => c.itemId)).toEqual([first().item_id]);
  });

  it("a copy that fails a check never displaces the verified one", () => {
    const store = new ItemStore();
    store.add(first(), { status: "verified" });
    const tampered = { ...first(), value: "1" };
    for (const status of ["rejected", "pending"] as const) {
      const added = store.add({ ...tampered, note: status }, { status });
      expect(added).toEqual({
        outcome: "added",
        itemId: first().item_id,
        newlyConflicted: false,
        upgraded: false,
      });
    }
    expect(store.conflicts().size).toBe(0);
    expect(store.effective().map((c) => c.itemId)).toEqual([first().item_id]);
    expect(store.rejected()).toHaveLength(1);
    expect(store.pending()).toHaveLength(1);
    // The same after a restart.
    const restored = ItemStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(restored.effective().map((c) => c.itemId)).toEqual([first().item_id]);
  });

  it("a pending copy that later verifies with other bytes makes the id conflicted", async () => {
    const store = new ItemStore();
    store.add(first(), { status: "verified" });
    const forged = await resign({ ...first(), value: "1" });
    expect(store.add(forged, { status: "pending" }).newlyConflicted).toBe(false);
    const upgraded = store.add(copy(forged), { status: "verified" });
    expect(upgraded).toMatchObject({ outcome: "replay", upgraded: true, newlyConflicted: true });
    expect(store.effective()).toEqual([]);
  });

  it("keeps a bounded number of copies that are not verified per id", () => {
    const store = new ItemStore();
    store.add(first(), { status: "verified" });
    for (let i = 0; i < 20; i++)
      store.add({ ...first(), value: String(i) }, { status: i % 2 ? "pending" : "rejected" });
    const held = store.copiesOf(first().item_id as string);
    expect(held.filter((c) => c.status === "verified")).toHaveLength(1);
    expect(held.length).toBeLessThanOrEqual(9);
    expect(store.effective()).toHaveLength(1);
  });

  it("holds an unverified item but never makes it effective, and refuses a non-item", () => {
    const store = new ItemStore();
    expect(store.add(first(), { status: "pending" }).outcome).toBe("added");
    expect(store.effective()).toEqual([]);
    expect(store.add({ value: "1" }, { status: "verified" }).outcome).toBe("invalid");
    expect(store.add("x", { status: "verified" }).outcome).toBe("invalid");
  });

  it("retires a corrected item once its correction is held, and a supersession alone retires nothing", () => {
    const items = exampleItems();
    const correction = items.find((i) => typeof i.replaces === "string");
    if (!correction) throw new Error("no correction");
    const replaced = correction.replaces as string;
    const store = new ItemStore();
    store.addSupersessions([{ item_id: replaced, replaced_by: correction.item_id as string }]);
    for (const i of items.filter((x) => x !== correction)) store.add(i, { status: "verified" });
    expect(store.effective().map((i) => i.itemId)).toContain(replaced);
    store.add(correction, { status: "verified" });
    expect(store.effective().map((i) => i.itemId)).not.toContain(replaced);
    expect(store.effective()).toHaveLength(items.length - 1);
  });

  it("round-trips through toJSON and fromJSON", async () => {
    const store = new ItemStore();
    for (const i of exampleItems()) store.add(i, { status: "verified" });
    store.add(await resign({ ...first(), value: "1" }), { status: "verified" });
    const restored = ItemStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(restored.toJSON()).toEqual(store.toJSON());
    expect([...restored.conflicts()]).toEqual([first().item_id]);
    expect(restored.effective().map((i) => i.itemId)).toEqual(
      store.effective().map((i) => i.itemId),
    );
  });
});

describe("conflicts across polls", () => {
  it("a later poll skips a replay, and a copy the archive does not hold stays pending beside the verified one", async () => {
    const [head, ...rest] = exampleItems();
    if (!head) throw new Error("no items");
    const store = new ItemStore();
    const one = await sync([head], store);
    expect(one.items.map((i) => i.added.outcome)).toEqual(["added"]);
    expect(one.items[0]?.ok).toBe(true);
    // The rest of the archive it read, which the page left out, is verified and kept too.
    expect(one.recovered).toHaveLength(rest.length);
    expect(one.recovered.every((i) => i.ok && i.archiveChecked)).toBe(true);

    const replay = await sync([copy(head), ...rest], store);
    expect(replay.items.map((i) => i.added.outcome)).toEqual([
      "replay",
      ...rest.map(() => "replay"),
    ]);
    expect(replay.newlyConflicted).toEqual([]);

    // Same id, different content, passing every check of its own: the archive holds the
    // genuine item, so the forged copy never verifies and the genuine one stays effective.
    const forged = await equivocate(head, "1");
    const run = await sync([forged], store);
    expect(run.items[0]?.verification.ok).toBe(true);
    expect(run.items[0]?.ok).toBe(false);
    expect(run.items[0]?.problems.some((p) => p.startsWith("archive: "))).toBe(true);
    expect(run.items[0]?.status).toBe("pending");
    expect(run.newlyConflicted).toEqual([]);
    expect(store.effective().map((i) => i.itemId)).toContain(head.item_id);
  });

  it("two verified copies under one id (no archive check) conflict, and neither is effective", async () => {
    const head = first();
    const forged = await equivocate(head, "1");
    const store = new ItemStore();
    const publisher = fakePublisher([head, forged]);
    const discovery = await discover(BASE, { fetch: publisher.fetch });
    const feed = selectFeed(discovery);
    const run = await syncFeed({
      discovery,
      feed,
      store,
      state: null,
      fetch: publisher.fetch,
      checkArchive: false,
    });
    expect(run.items.map((i) => i.added.outcome)).toEqual(["added", "conflict"]);
    expect(run.newlyConflicted).toEqual([head.item_id]);
    expect(run.newlyEffective).toEqual([]);
    expect(store.effective().map((c) => c.itemId)).not.toContain(head.item_id);
    for (const again of [copy(head), copy(forged)]) {
      const later = await sync([again], store);
      expect(later.items.map((i) => i.added.outcome)).toEqual(["replay"]);
    }
    expect(store.copiesOf(head.item_id as string)).toHaveLength(2);
  });

  it("a tampered response does not remove a genuine item, now or after a restart", async () => {
    const items = exampleItems();
    const store = new ItemStore();
    await sync(items, store);
    expect(store.effective()).toHaveLength(7);
    const [head] = items;
    if (!head) throw new Error("no items");
    // A changed value without a new signature: its own bytes fail, so it is rejected.
    const tampered = await sync([{ ...copy(head), value: "999" }], store);
    expect(tampered.items[0]?.status).toBe("rejected");
    expect(tampered.items[0]?.added.outcome).toBe("added");
    expect(store.conflicts().size).toBe(0);
    expect(store.effective()).toHaveLength(7);
    const restored = ItemStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    const again = await sync(items, restored);
    expect(again.newlyEffective).toEqual([]);
    expect(restored.effective()).toHaveLength(7);
    // A rejected copy is not checked again.
    expect(restored.pending()).toEqual([]);
  });
});
