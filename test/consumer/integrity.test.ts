/**
 * Item ids across polls (SPEC.md 3.1): a replay is skipped, a different item
 * under a held id is a conflict that is flagged and never replaces the
 * copy held, and an item with no canonical form poisons its id. The cases
 * are the ones the apiv2 playground's integrity tests pinned down, on
 * synthetic vector data only.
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
    expect(store.add(first(), { verified: true }).outcome).toBe("added");
    expect(store.add(copy(first()), { verified: true }).outcome).toBe("replay");
    expect(store.copiesOf(first().item_id as string)).toHaveLength(1);
    expect(store.effective()).toHaveLength(1);
  });

  it("flags a different item under a held id, keeps both copies, and never makes either effective", async () => {
    const store = new ItemStore();
    store.add(first(), { verified: true });
    const forged = await resign({ ...first(), value: "1" });
    const result = store.add(forged, { verified: true });
    expect(result).toEqual({
      outcome: "conflict",
      item_id: first().item_id,
      newlyConflicted: true,
      upgraded: false,
    });
    expect(store.copiesOf(first().item_id as string).map((c) => c.raw.value)).toEqual([
      first().value,
      "1",
    ]);
    expect(store.effective()).toEqual([]);
    // A third, different copy: still a conflict, not newly flagged.
    const third = store.add(await resign({ ...first(), value: "2" }), { verified: true });
    expect(third).toEqual({
      outcome: "conflict",
      item_id: first().item_id,
      newlyConflicted: false,
      upgraded: false,
    });
    // Each copy served again is a replay of a held copy.
    expect(store.add(copy(forged), { verified: true }).outcome).toBe("replay");
    expect(store.add(first(), { verified: true }).outcome).toBe("replay");
  });

  it("an item with no canonical form poisons its id for later copies", () => {
    const store = new ItemStore();
    // A JSON number has no CADF canonical form.
    const unhashable: JsonObject = { ...first(), note: 1 };
    expect(store.add(unhashable, { verified: false })).toEqual({
      outcome: "conflict",
      item_id: first().item_id,
      newlyConflicted: true,
      upgraded: false,
    });
    expect(store.add(copy(unhashable), { verified: false }).outcome).toBe("replay");
    const later = store.add(first(), { verified: true });
    expect(later).toEqual({
      outcome: "conflict",
      item_id: first().item_id,
      newlyConflicted: false,
      upgraded: false,
    });
    expect(store.effective()).toEqual([]);
  });

  it("holds an unverified item but never makes it effective, and refuses a non-item", () => {
    const store = new ItemStore();
    expect(store.add(first(), { verified: false }).outcome).toBe("added");
    expect(store.effective()).toEqual([]);
    expect(store.add({ value: "1" }, { verified: true }).outcome).toBe("invalid");
    expect(store.add("x", { verified: true }).outcome).toBe("invalid");
  });

  it("retires a corrected item once its correction is held, and a supersession alone retires nothing", () => {
    const items = exampleItems();
    const correction = items.find((i) => typeof i.replaces === "string");
    if (!correction) throw new Error("no correction");
    const replaced = correction.replaces as string;
    const store = new ItemStore();
    store.addSupersessions([{ item_id: replaced, replaced_by: correction.item_id as string }]);
    for (const i of items.filter((x) => x !== correction)) store.add(i, { verified: true });
    expect(store.effective().map((i) => i.item_id)).toContain(replaced);
    store.add(correction, { verified: true });
    expect(store.effective().map((i) => i.item_id)).not.toContain(replaced);
    expect(store.effective()).toHaveLength(items.length - 1);
  });

  it("round-trips through toJSON and fromJSON", async () => {
    const store = new ItemStore();
    for (const i of exampleItems()) store.add(i, { verified: true });
    store.add(await resign({ ...first(), value: "1" }), { verified: true });
    const restored = ItemStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(restored.toJSON()).toEqual(store.toJSON());
    expect([...restored.conflicts()]).toEqual([first().item_id]);
    expect(restored.effective().map((i) => i.item_id)).toEqual(
      store.effective().map((i) => i.item_id),
    );
  });
});

describe("conflicts across polls", () => {
  it("a later poll skips a replay and flags a conflicting reuse; a third poll still refuses the id", async () => {
    const [head, ...rest] = exampleItems();
    if (!head) throw new Error("no items");
    const store = new ItemStore();
    const one = await sync([head], store);
    expect(one.items.map((i) => i.added.outcome)).toEqual(["added"]);
    expect(one.items[0]?.verification.ok).toBe(true);

    const replay = await sync([copy(head), ...rest], store);
    expect(replay.items.map((i) => i.added.outcome)).toEqual([
      "replay",
      ...rest.map(() => "added"),
    ]);
    expect(replay.newlyConflicted).toEqual([]);

    // Same id, different content, re-signed so its own signature passes: only the archive and
    // the store catch it.
    const forged = await resign({ ...head, value: "1" });
    const conflict = await sync([forged], store);
    expect(conflict.items[0]?.verification.checks.signature.status).toBe("pass");
    expect(conflict.items[0]?.archiveProblems.length).toBeGreaterThan(0);
    expect(conflict.items[0]?.added.outcome).toBe("conflict");
    expect(conflict.newlyConflicted).toEqual([head.item_id]);
    expect(store.effective().map((i) => i.item_id)).not.toContain(head.item_id);

    const third = await sync([await resign({ ...head, value: "2" })], store);
    expect(third.items[0]?.added.outcome).toBe("conflict");
    expect(third.newlyConflicted).toEqual([]);
  });

  it("a same-poll conflict keeps both copies, and a later poll of either adds nothing", async () => {
    const head = first();
    const forged = await resign({ ...head, value: "1" });
    const store = new ItemStore();
    const run = await sync([head, forged], store);
    expect(run.items.map((i) => i.added.outcome)).toEqual(["added", "conflict"]);
    expect(store.copiesOf(head.item_id as string)).toHaveLength(2);
    for (const again of [copy(head), copy(forged)]) {
      const later = await sync([again], store);
      expect(later.items.map((i) => i.added.outcome)).toEqual(["replay"]);
    }
    expect(store.copiesOf(head.item_id as string)).toHaveLength(2);
  });
});
