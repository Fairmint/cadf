/**
 * The file adapters under a process that stops at any point: whatever file
 * operation it stopped before, the next process loads the state, and the runs
 * end as if nothing had happened, over daily runs, a correction and an
 * observer change.
 */
import { describe, expect, it } from "vitest";
import { verifyItemAnchor, verifyItemSignature } from "../../src/core/item.js";
import { ManualClock, MemoryLedger, MemoryStore } from "../../src/publisher/index.js";
import { MemoryFeedReader, servedLog } from "../../src/server/index.js";
import { FileArchive, FileStore } from "../../src/service/file-adapters.js";
import { CrashError, CrashFiles, type CrashKind } from "../helpers/crash-files.js";
import { SMALL_SCENARIO, type SmallFeed, smallFeed } from "../helpers/small-feed.js";

const FEED = "small";
const KINDS: readonly CrashKind[] = ["killed", "power_cut"];

interface World {
  files: CrashFiles;
  ledger: MemoryLedger;
  clock: ManualClock;
}

function world(files = new CrashFiles()): World {
  const clock = new ManualClock("2026-12-01T12:00:00Z");
  return { files, clock, ledger: new MemoryLedger(clock) };
}

/** A process: adapters opened afresh over the world's disk and ledger. */
async function start(w: World): Promise<{ feed: SmallFeed; store: FileStore }> {
  const store = new FileStore("/state", w.files);
  const feed = await smallFeed(store, {
    ledger: w.ledger,
    clock: w.clock,
    archive: new FileArchive("/state/archive", w.files),
  });
  return { feed, store };
}

/** Runs the scenario; each time the process stops, `restart` gives the disk of the next one. */
async function runAll(w: World, restart: (files: CrashFiles) => CrashFiles, from = 0) {
  let crashes = 0;
  let process = await start(w);
  for (let i = from; i < SMALL_SCENARIO.length; ) {
    try {
      await SMALL_SCENARIO[i]?.run(process.feed);
      i++;
    } catch (e) {
      if (!(e instanceof CrashError)) throw e;
      if (++crashes > 1000) throw new Error("no progress");
      w.files = restart(w.files);
      process = await start(w);
    }
  }
  return crashes;
}

/** What must not depend on where a process stopped. Throws when the feed does not verify. */
async function outcome(w: World) {
  const store = new FileStore("/state", w.files);
  const log = await MemoryFeedReader.fromStore(store, FEED).feedLog(FEED);
  if (!log) throw new Error("no log");
  servedLog(FEED, log);
  const { feed } = await start(w);
  const publicKey = await feed.ctx.adapters.signer.publicKey();
  const snapshots = store.list(FEED).map((s) => {
    const onLedger = w.ledger.declarations.filter(
      (d) => d.args.as_of === s.sign?.items[0]?.as_of && d.args.revision === String(s.key.revision),
    );
    for (const item of s.sign?.items ?? []) {
      expect(verifyItemSignature(item, publicKey)).toBe(true);
      expect(verifyItemAnchor(item, onLedger[0]?.args.merkle_root).ok).toBe(true);
    }
    return {
      key: s.key,
      logIndex: s.log_index,
      published: s.publish !== undefined,
      anchor: s.anchor?.contract_id === onLedger[0]?.ref.contract_id,
      declarations: onLedger.length,
      items: s.sign?.items.map((i) => [i.item_id, i.value, i.replaces]),
    };
  });
  return {
    snapshots,
    active: w.ledger.active().length,
    log: log.entries.map((e) => [e.date, e.revision, e.active, e.observerChanges?.length]),
    observers: log.head.observers,
    objects: w.files
      .list("/state/archive")
      .filter((n) => !n.endsWith(".tmp"))
      .sort(),
  };
}

const uninterrupted = async (w = world(), from = 0) => {
  await runAll(w, (f) => f, from);
  return { expected: await outcome(w), operations: w.files.operations };
};

/** The disk an earlier version left after the scenario's first step, and the ledger it wrote to. */
async function earlierVersion(stopAfter?: number): Promise<World> {
  const w = world(new CrashFiles(new Map(), stopAfter));
  const memory = new MemoryStore();
  const archive = new FileArchive("/state/archive", new CrashFiles());
  await SMALL_SCENARIO[0]?.run(
    await smallFeed(memory, { ledger: w.ledger, clock: w.clock, archive }),
  );
  w.files.set("/state/store.json", JSON.stringify(memory.export()));
  return w;
}

describe("a process that stops at a file operation", () => {
  it.each(KINDS)("loses nothing, whichever operation it is (%s)", async (kind) => {
    const { expected, operations } = await uninterrupted();
    expect(expected.snapshots.map((s) => [s.published, s.anchor, s.declarations])).toEqual(
      // The entry replaced by the observer change is a second declaration of its snapshot.
      [
        [true, true, 1],
        [true, true, 2],
        [true, true, 1],
        [true, true, 1],
      ],
    );
    expect(operations).toBeGreaterThan(100);
    for (let stop = 0; stop < operations; stop++) {
      const w = world(new CrashFiles(new Map(), stop));
      expect(await runAll(w, (f) => f.restart(kind)), `stop ${stop}`).toBe(1);
      // What a run went on from, or found done, is on the disk.
      w.files = w.files.restart("power_cut");
      expect(await outcome(w), `stop ${stop}`).toEqual(expected);
    }
  });

  it.each(KINDS)("still finishes when it stops after every second write (%s)", async (kind) => {
    const { expected } = await uninterrupted();
    // A life syncs the three directories it goes on from. Then three operations make one
    // write; a correction computes and decides in one life, and syncs the archive's directory
    // in between, for the methodology that is there already.
    const w = world(new CrashFiles(new Map(), 10));
    expect(await runAll(w, (f) => f.restart(kind, 10))).toBeGreaterThan(10);
    w.files = w.files.restart("power_cut");
    expect(await outcome(w)).toEqual(expected);
  });

  it.each(KINDS)("moves an earlier version's store.json over, once (%s)", async (kind) => {
    const { expected, operations } = await uninterrupted(await earlierVersion(), 1);
    expect(expected.snapshots).toHaveLength(4);
    // The move is the first write: two snapshots, the index, then the write itself.
    for (let stop = 0; stop < Math.min(operations, 15); stop++) {
      const w = await earlierVersion(stop);
      const old = w.files.read("/state/store.json");
      await runAll(w, (f) => f.restart(kind), 1);
      expect(await outcome(w), `stop ${stop}`).toEqual(expected);
      expect(w.files.read("/state/store.json")).toEqual(old);
    }
  });
});
