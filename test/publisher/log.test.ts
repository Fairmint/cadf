import { describe, expect, it } from "vitest";
import {
  consistencyProof,
  logLeafHash,
  logRoot,
  verifyConsistency,
  verifyLogInclusion,
} from "../../src/core/index.js";
import type { ArchiveSnapshot } from "../../src/core/types.js";
import {
  archiveCommandId,
  archiveSnapshotKey,
  LogConflictError,
  logEntryOf,
  MemoryStore,
  type PublisherContext,
  PublisherError,
  runCorrection,
  runSnapshot,
  runThrough,
  type SnapshotKey,
} from "../../src/publisher/index.js";
import { addDays } from "../../src/rules/index.js";
import { type CorrectionTask, runJob } from "../../src/runtime/index.js";
import { ledgerWith, storeWith } from "../helpers/delegate.js";
import { FEED_START, type FeedEnv, feedEnv } from "../helpers/feed.js";

const FEED = "example-equity";
const ONBOARDED = "example.com/companies_onboarded_count";
const day = (n: number) => addDays(FEED_START, n);

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

function setup(config: Partial<PublisherContext["config"]> = {}): FeedEnv & { store: MemoryStore } {
  const store = new MemoryStore();
  const env = feedEnv(store);
  Object.assign(env.ctx.config, config);
  return { ...env, store };
}

const keyText = (k: SnapshotKey) => `${k.date} r${k.revision}`;

/**
 * Checks the ledger and the archive against the store's log: every
 * declaration with a history follows the one before it, its root and size
 * are the core log root and size of the log up to its own entry, consecutive
 * logs are consistent, and every archive object proves its entry.
 */
async function checkChain(env: FeedEnv & { store: MemoryStore }): Promise<void> {
  const log = await env.store.loadLog(FEED);
  const entries = log.map((r) => logEntryOf(r.key, r.merkle_root));
  const leaves = entries.map(logLeafHash);
  const withHistory = env.ledger.declarations.filter((d) => d.args.history !== null);
  let previous: { id: string; size: number; root: string } | null = null;
  for (const d of withHistory) {
    const h = must(d.args.history);
    const size = Number(h.size);
    expect(h.root).toBe(logRoot(entries.slice(0, size)));
    expect(entries[size - 1]?.merkleRoot).toBe(d.args.merkle_root);
    if (previous) {
      expect(h.previous).toBe(previous.id);
      expect(size).toBe(previous.size + 1);
      const proof = consistencyProof(leaves, previous.size, size);
      expect(verifyConsistency(previous.size, size, previous.root, h.root, proof)).toBe(true);
    }
    previous = { id: d.ref.contract_id, size, root: h.root };
  }
  const head = must(log.at(-1));
  expect(previous?.size).toBe(log.length);
  expect(previous?.id).toBe(head.contract_id);
  for (const record of log.filter((r) => r.history !== null)) {
    const text = must(env.archive.text(archiveSnapshotKey(record.key)));
    const snap = JSON.parse(text) as ArchiveSnapshot;
    const proof = must(snap.log_proof);
    expect(snap.declaration.log_index).toBe(String(record.log_index));
    expect(
      verifyLogInclusion({
        entry: must(entries[record.log_index]),
        logIndex: record.log_index,
        logSize: Number(proof.head_size),
        path: proof.inclusion_path,
        root: proof.head_root,
      }),
    ).toBe(true);
    const size = record.log_index + 1;
    const before = log[record.log_index - 1];
    if (before?.history) {
      expect(
        verifyConsistency(
          size - 1,
          size,
          before.history.root,
          must(record.history).root,
          must(snap.consistency_proof),
        ),
      ).toBe(true);
    } else {
      expect(snap.consistency_proof).toBeNull();
    }
  }
}

describe("history log: root mode", () => {
  it("keeps one active declaration over a log of every snapshot, a correction included", async () => {
    const env = setup();
    await runThrough(env.ctx, day(4));
    await runCorrection(env.ctx, day(1), [ONBOARDED]);
    await runThrough(env.ctx, day(6));
    const log = await env.store.loadLog(FEED);
    expect(log.map((r) => keyText(r.key))).toEqual([
      `${day(0)} r1`,
      `${day(1)} r1`,
      `${day(2)} r1`,
      `${day(3)} r1`,
      `${day(4)} r1`,
      `${day(1)} r2`,
      `${day(5)} r1`,
      `${day(6)} r1`,
    ]);
    expect(env.ledger.active()).toHaveLength(1);
    expect(log.map((r) => r.active)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    // The correction still names the declaration it corrects.
    const correction = must(env.ledger.declarations.find((d) => d.commandId.endsWith("-r2")));
    expect(correction.args.supersedes).toBe(log[1]?.contract_id);
    expect((await env.store.loadSnapshot(log[5]?.key as SnapshotKey))?.log_index).toBe(5);
    await checkChain(env);
  });

  it("recovers an advance whose reply was lost with one declaration", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    env.ledger.loseNextReply = true;
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow(/socket hang up/);
    const r = await runSnapshot(env.ctx, day(1));
    expect(r.status).toBe("published");
    expect(env.ledger.declarations).toHaveLength(2);
    expect(env.ledger.active().map((d) => d.ref.contract_id)).toEqual([
      must(r.state.anchor).contract_id,
    ]);
    await checkChain(env);
  });

  it("anchors nothing later while an earlier entry is reserved but not anchored", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    const ledger = env.ctx.adapters.ledger;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: async () => {
        throw new Error("ledger down");
      },
    });
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow(/ledger down/);
    env.ctx.adapters.ledger = ledger;
    await expect(runCorrection(env.ctx, day(0), [ONBOARDED])).rejects.toThrow(
      new RegExp(`${day(1)} r1 holds log entry 1 but is not anchored`),
    );
    await runThrough(env.ctx, day(2));
    await checkChain(env);
  });

  it("refuses a second writer that appends from a stale log", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    const stale = await env.store.loadLog(FEED);
    await runSnapshot(env.ctx, day(1));
    env.ctx.adapters.store = storeWith(env.store, { loadLog: async () => stale });
    await expect(runSnapshot(env.ctx, day(2))).rejects.toBeInstanceOf(LogConflictError);
    expect(env.ledger.declarations).toHaveLength(2);
    env.ctx.adapters.store = env.store;
    await runSnapshot(env.ctx, day(2));
    await checkChain(env);
  });
});

describe("history log: full mode", () => {
  it("extends when an observer is dropped, and that declaration stays active", async () => {
    const env = setup({ mode: "full", observers: ["obs-a", "obs-b"] });
    await runThrough(env.ctx, day(1));
    env.ctx.config.observers = ["obs-a"];
    await runSnapshot(env.ctx, day(2));
    await runSnapshot(env.ctx, day(3));
    const plans = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const s = await env.store.loadSnapshot({ feed_id: FEED, date: day(n), revision: 1 });
        return s?.log?.history === "log" ? s.log.action : null;
      }),
    );
    expect(plans).toEqual(["advance", "extend", "advance"]);
    const log = await env.store.loadLog(FEED);
    // The last declaration obs-b observes stays active beside the head.
    expect(env.ledger.active().map((d) => d.ref.contract_id)).toEqual([
      log[1]?.contract_id,
      log[3]?.contract_id,
    ]);
    expect(log.map((r) => r.active)).toEqual([false, true, false, true]);
    await checkChain(env);
  });
});

describe("history log: a mode change on resume", () => {
  it("refuses to anchor a snapshot in another mode than its log step was planned in", async () => {
    const env = setup({ mode: "root", observers: ["obs-a", "obs-b"] });
    await runThrough(env.ctx, day(1));
    env.ctx.config.observers = ["obs-a"];
    const ledger = env.ctx.adapters.ledger;
    const submitted: string[] = [];
    let down = true;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: async (current, next, id, choice) => {
        submitted.push(`${choice} ${next.mode}`);
        if (down) throw new Error("ledger down");
        return ledger.advanceDeclaration(current, next, id, choice);
      },
    });
    await expect(runSnapshot(env.ctx, day(2))).rejects.toThrow(/ledger down/);
    down = false;
    env.ctx.config.mode = "full";
    await expect(runSnapshot(env.ctx, day(2))).rejects.toThrow(/planned in root mode/);
    env.ctx.config.mode = "root";
    const r = await runSnapshot(env.ctx, day(2));
    expect(r.state.log).toMatchObject({ action: "advance", mode: "root" });
    expect(submitted).toEqual(["advance root", "advance root"]);
    await checkChain(env);
  });
});

describe("history log: settling a resumed snapshot", () => {
  it("keeps or archives earlier declarations by the anchored mode, not the run's", async () => {
    const env = setup({ history: "keep-active", mode: "full", observers: ["obs-a", "obs-b"] });
    await runThrough(env.ctx, day(1));
    const legacy = env.ledger.declarations.map((d) => d.ref.contract_id);
    expect(legacy).toHaveLength(2);
    env.ctx.config.history = "log";
    env.ctx.config.observers = ["obs-a"];
    // Anchored in full mode, then the run stops before publishing.
    const signer = env.ctx.adapters.signer;
    env.ctx.adapters.signer = {
      keyId: signer.keyId,
      alg: signer.alg,
      sign: async () => {
        throw new Error("signer down");
      },
      publicKey: () => signer.publicKey(),
    };
    await expect(runSnapshot(env.ctx, day(2))).rejects.toThrow(/signer down/);
    env.ctx.adapters.signer = signer;
    env.ctx.config.mode = "root";
    const r = await runSnapshot(env.ctx, day(2));
    expect(r.state.anchor?.mode).toBe("full");
    expect(r.state.log).toMatchObject({ action: "extend", mode: "full" });
    // A full-mode head without obs-b keeps every declaration obs-b was shown.
    const head = must(env.ledger.declarations.at(-1)).ref.contract_id;
    expect(env.ledger.active().map((d) => d.ref.contract_id)).toEqual([...legacy, head]);
    expect(env.ledger.archives.size).toBe(0);
    const log = await env.store.loadLog(FEED);
    expect(log.map((record) => record.active)).toEqual([true, true, true]);
  });
});

describe("history log: a feed whose declarations predate it", () => {
  it("logs every earlier snapshot, advances the newest and archives the others", async () => {
    const env = setup({ history: "keep-active" });
    await runThrough(env.ctx, day(3));
    env.clock.advance(3_600_000);
    await runCorrection(env.ctx, day(1), [ONBOARDED]);
    const legacy = env.ledger.declarations.map((d) => d.ref.contract_id);
    expect(legacy).toHaveLength(5);
    env.ctx.config.history = "log";
    // The second archive fails once: the run stops and a rerun finishes it.
    const ledger = env.ctx.adapters.ledger;
    let archives = 0;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      archiveDeclaration: async (cid, id) => {
        if (++archives === 2) throw new Error("ledger down");
        return ledger.archiveDeclaration(cid, id);
      },
    });
    await expect(runSnapshot(env.ctx, day(4))).rejects.toThrow(/ledger down/);
    await runSnapshot(env.ctx, day(4));

    const log = await env.store.loadLog(FEED);
    // Anchoring order: the correction was anchored after the day it corrects.
    expect(log.map((r) => keyText(r.key))).toEqual([
      `${day(0)} r1`,
      `${day(1)} r1`,
      `${day(2)} r1`,
      `${day(3)} r1`,
      `${day(1)} r2`,
      `${day(4)} r1`,
    ]);
    const head = must(env.ledger.declarations.at(-1));
    expect(head.args.history).toMatchObject({ size: "6", previous: legacy[4] });
    expect(env.ledger.active().map((d) => d.ref.contract_id)).toEqual([head.ref.contract_id]);
    expect([...env.ledger.archives].sort()).toEqual(
      legacy
        .slice(0, 4)
        .map((cid) => archiveCommandId(FEED, cid))
        .sort(),
    );
    expect(log.map((r) => r.history === null)).toEqual([true, true, true, true, true, false]);
    await checkChain(env);
  });
});

describe("history log: the order of a feed's earlier snapshots", () => {
  it("enters them by anchor record time, then date, then revision, whatever their publication order", async () => {
    const env = setup({ history: "keep-active" });
    await runThrough(env.ctx, day(2));
    env.ctx.config.history = "log";
    const store = env.store;
    // Published day 2, day 1, day 0; anchored day 1 and day 2 (one record time), then day 0.
    const times = new Map([
      [day(0), { record: "2026-01-01T00:00:00.000002Z", published: "2026-02-03T00:00:00Z" }],
      [day(1), { record: "2026-01-01T00:00:00.000001Z", published: "2026-02-02T00:00:00Z" }],
      [day(2), { record: "2026-01-01T00:00:00.000001Z", published: "2026-02-01T00:00:00Z" }],
    ]);
    env.ctx.adapters.store = storeWith(store, {
      anchoredSnapshots: async (f) =>
        (await store.anchoredSnapshots(f)).reverse().map((s) => {
          const t = must(times.get(s.key.date));
          return {
            ...s,
            anchor: { ...must(s.anchor), record_time: t.record },
            publish: { ...must(s.publish), published_at: t.published },
          };
        }),
    });
    await runSnapshot(env.ctx, day(3));
    const log = await store.loadLog(FEED);
    expect(log.map((r) => keyText(r.key))).toEqual([
      `${day(1)} r1`,
      `${day(2)} r1`,
      `${day(0)} r1`,
      `${day(3)} r1`,
    ]);
  });
});

describe("history: keep-active", () => {
  it("creates every declaration plainly, with no history, and keeps them all active", async () => {
    const env = setup({ history: "keep-active" });
    await runThrough(env.ctx, day(2));
    const r2 = await runCorrection(env.ctx, day(1), [ONBOARDED]);
    expect(env.ledger.active()).toHaveLength(4);
    expect(env.ledger.declarations.every((d) => d.args.history === null)).toBe(true);
    expect(must(env.ledger.declarations.at(-1)).args.supersedes).toBe(
      env.ledger.declarations[1]?.ref.contract_id,
    );
    expect(await env.store.loadLog(FEED)).toEqual([]);
    const snap = JSON.parse(must(env.archive.text(archiveSnapshotKey(r2.key)))) as ArchiveSnapshot;
    expect(snap.declaration.log_index).toBeUndefined();
    expect(snap.log_proof).toBeUndefined();
  });

  it("is refused once the feed has a log", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    env.ctx.config.history = "keep-active";
    await expect(runSnapshot(env.ctx, day(1))).rejects.toBeInstanceOf(PublisherError);
  });
});

describe("feed job with a log", () => {
  it("finishes a correction holding the log's next entry before any later day", async () => {
    const env = setup();
    const ledger = env.ctx.adapters.ledger;
    let down = true;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: async (current, next, id, choice) => {
        if (next.supersedes !== null && down) throw new Error("ledger timeout");
        return ledger.advanceDeclaration(current, next, id, choice);
      },
    });
    const tasks: CorrectionTask[] = [
      {
        id: "req-1",
        date: day(0),
        series: [ONBOARDED],
        requestedAt: new Date(`${day(2)}T12:00:00Z`),
      },
    ];
    const running: CorrectionTask[] = [];
    const deps = {
      methodology: env.ctx.methodology,
      effectiveMethodology: async () => env.ctx.methodology,
      methodologyFor: async () => env.ctx.methodology,
      context: () => env.ctx,
      alerts: { snapshot() {}, preview() {}, failed() {}, waiting() {} },
      corrections: {
        running: async () => running,
        claim: async () => {
          const t = tasks.shift() ?? null;
          if (t) running.push(t);
          return t;
        },
        assign: async (_id: string, revision: number) => {
          if (running[0]) running[0].revision = revision;
        },
        complete: async () => {
          running.length = 0;
        },
        fail: async () => {},
      },
    };
    const first = await runJob(deps, new Date(`${day(2)}T00:30:00Z`));
    expect(first.correction?.status).toBe("retrying");
    down = false;
    const second = await runJob(deps, new Date(`${day(4)}T00:30:00Z`));
    expect(second.correction?.status).toBe("done");
    expect(second.snapshots.map((s) => s.date)).toEqual([day(2), day(3)]);
    const log = await env.store.loadLog(FEED);
    expect(log.map((r) => keyText(r.key))).toEqual([
      `${day(0)} r1`,
      `${day(1)} r1`,
      `${day(0)} r2`,
      `${day(2)} r1`,
      `${day(3)} r1`,
    ]);
    await checkChain(env);
  });
});

describe("MemoryStore log", () => {
  it("appends once per position and refuses a stale writer", async () => {
    const env = setup();
    await runThrough(env.ctx, day(1));
    const [a, b] = (await env.store.loadLog(FEED)).map((r) => r.key) as [SnapshotKey, SnapshotKey];
    await env.store.appendLog(FEED, 0, [a, b]);
    await expect(env.store.appendLog(FEED, 1, [a])).rejects.toBeInstanceOf(LogConflictError);
    await expect(env.store.appendLog(FEED, 2, [a])).rejects.toThrow(/already holds/);
  });
});
