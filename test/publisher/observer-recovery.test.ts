/**
 * An observer change that committed while its reply was lost, resumed after
 * the configured observers changed again; and the states that look like one
 * and are not. Over the Canton client, which finds a command it already
 * submitted by its update.
 */
import { describe, expect, it } from "vitest";
import { CantonDeclarationLedger } from "../../src/canton/index.js";
import {
  archiveSnapshotKey,
  errorContext,
  type LedgerClient,
  type LogRecord,
  MemoryStore,
  observerChangeCommandId,
  runSnapshot,
  runThrough,
} from "../../src/publisher/index.js";
import { buildLog, logMembersFinder, MemoryFeedReader, servedLog } from "../../src/server/index.js";
import { ledgerWith, storeWith } from "../helpers/delegate.js";
import { FakeLedger, PUBLISHER } from "../helpers/fake-canton-ledger.js";
import { FEED_START, feedEnv } from "../helpers/feed.js";
import { addDays } from "../helpers/time.js";

const FEED = "example-equity";
const day = (n: number) => addDays(FEED_START, n);

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

/** A feed whose first day is anchored with `observers`. */
async function started(observers: string[]) {
  const store = new MemoryStore();
  const fake = new FakeLedger();
  const ledger = new CantonDeclarationLedger({ api: fake, publisherParty: PUBLISHER });
  const { ctx, archive } = feedEnv(store, { ledger: () => ledger });
  const observe = (next: string[]) => {
    ctx.config.observers = next;
  };
  const wrap = (overrides: Partial<LedgerClient>) => {
    ctx.adapters.ledger = ledgerWith(ledger, overrides);
  };
  observe(observers);
  await runSnapshot(ctx, day(0));
  // Every retry comes later than the participant deduplicates commands.
  fake.dedupExpired = true;
  const firstEntry = async () => must((await store.loadLog(FEED))[0]);
  return { store, fake, archive, ledger, ctx, observe, wrap, firstEntry };
}
type Env = Awaited<ReturnType<typeof started>>;

/** The second day fails because the reply of its observer change `step` is lost. */
async function interrupted(env: Env, observers: string[], step: "remove" | "add"): Promise<void> {
  env.observe(observers);
  env.wrap({
    changeObservers: (current, declaration, next, id) => {
      if (id.includes(`-observers-${step}-`)) env.fake.loseNextReply = true;
      return env.ledger.changeObservers(current, declaration, next, id);
    },
  });
  await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("socket hang up");
  env.ctx.adapters.ledger = env.ledger;
}

const secondDay = (env: Env) =>
  env.store.loadSnapshot({ feed_id: FEED, as_of: day(1), revision: 1 });

const observersOf = (record: LogRecord) => record.observer_changes.map((c) => c.observers);

/** Every declaration the ledger holds of the first two entries is in the store's log, once. */
async function checkRecorded(env: Env): Promise<void> {
  const log = await env.store.loadLog(FEED);
  const recorded = log.flatMap((r) => [
    must(r.contract_id),
    ...r.observer_changes.map((c) => c.contract_id),
  ]);
  expect(env.fake.created.map((c) => c.contractId)).toEqual(recorded);
  let head = "";
  for (const change of must(log[0]).observer_changes) {
    head = head === "" ? must(log[0]?.contract_id) : head;
    const step = change.command_id.includes("-remove-") ? "remove" : "add";
    expect(change.command_id).toBe(observerChangeCommandId(FEED, head, step));
    const created = must(env.fake.created.find((c) => c.contractId === change.contract_id));
    expect(created.commandId).toBe(change.command_id);
    head = change.contract_id;
  }
}

/** Each archived and served snapshot names the history its own declaration has on the ledger, and the head its observers. */
async function checkArchived(env: Env): Promise<void> {
  const served = servedLog(
    FEED,
    must(await MemoryFeedReader.fromStore(env.store, FEED).feedLog(FEED)),
  );
  const membersOf = logMembersFinder(served);
  const publisher = { partyId: PUBLISHER, displayName: "Example", cnsName: null };
  const { head } = buildLog({ served, publisher, network: "devnet" });
  const newest = must(env.fake.created.find((c) => c.contractId === head.contract_id)).args;
  expect(head.history).toEqual(newest.history);
  expect(head.observers).toEqual(newest.observers);
  const log = await env.store.loadLog(FEED);
  for (const { key, contract_id } of log) {
    const created = must(env.fake.created.find((c) => c.contractId === contract_id));
    const text = must(env.archive.text(archiveSnapshotKey(key)));
    const { declaration } = JSON.parse(text) as { declaration: { history: unknown } };
    expect(declaration.history).toEqual(created.args.history);
    const snapshot = { asOf: key.as_of, revision: key.revision, contractId: must(contract_id) };
    expect(membersOf(snapshot).history).toEqual(created.args.history);
  }
}

describe("an observer change whose reply was lost", () => {
  it.each<[string, string[], string[], "remove" | "add", string[], string[][]]>([
    ["set back", [], ["obs-a"], "add", [], [["obs-a"], []]],
    ["set to another list", [], ["obs-a"], "add", ["obs-b"], [["obs-a"], [], ["obs-b"]]],
    ["left as they are", [], ["obs-a"], "add", ["obs-a"], [["obs-a"]]],
    [
      "set back after a removal",
      ["obs-a", "obs-b"],
      ["obs-b"],
      "remove",
      ["obs-b", "obs-a"],
      [["obs-b"], ["obs-b", "obs-a"]],
    ],
    [
      "set back after a removal that was recorded",
      ["obs-a"],
      ["obs-b"],
      "add",
      ["obs-a"],
      [[], ["obs-b"], [], ["obs-a"]],
    ],
  ])(
    "is recorded when the observers are %s",
    async (_how, first, changed, step, then, expected) => {
      const env = await started(first);
      await interrupted(env, changed, step);
      env.observe(then);
      expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
      expect(observersOf(await env.firstEntry())).toEqual(expected);
      await checkRecorded(env);
      await runThrough(env.ctx, day(2));
      const active = await env.ledger.activeDeclarations(FEED);
      expect(active.map((d) => [d.history?.size, d.observers])).toEqual([["3", then]]);
    },
  );

  it("is told from a copy made by hand", async () => {
    const env = await started([]);
    const args = must(env.fake.created[0]).args;
    // Reads like a change that added obs-x, and is older than the real one.
    await env.fake.submitAndWaitForTransaction({
      commands: [
        {
          CreateCommand: {
            templateId: "#cadf-declaration:Cadf.Declaration:CadfDeclaration",
            createArguments: { ...args, observers: ["obs-x"] },
          },
        },
      ],
      commandId: "by-hand",
      submissionId: "by-hand",
      actAs: [PUBLISHER],
      packageIdSelectionPreference: [],
      transactionFormat: {} as never,
    });
    await interrupted(env, ["obs-a"], "add");
    env.observe([]);
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
    expect(observersOf(await env.firstEntry())).toEqual([["obs-a"], []]);
    // The copy is not the publisher's to archive.
    expect(must(env.fake.created[1])).toMatchObject({ commandId: "by-hand", active: true });
  });

  it("is resumed as before by a client that cannot list declarations", async () => {
    const env = await started([]);
    await interrupted(env, ["obs-a"], "add");
    const { activeDeclarations: _none, ...partial } = ledgerWith(env.ledger, {});
    env.ctx.adapters.ledger = partial as LedgerClient;
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
    expect(observersOf(await env.firstEntry())).toEqual([["obs-a"]]);
    await checkRecorded(env);
  });
});

describe("an observer change that lands after the next snapshot was planned", () => {
  /** The second day is planned, and only then does the ledger take the change to `changed`. */
  async function late(env: Env, changed: string[], anchorReply: "lost" | "kept" = "kept") {
    let submit: (() => Promise<unknown>) | null = null;
    env.observe(changed);
    env.wrap({
      changeObservers: (current, declaration, next, id) => {
        submit = () => env.ledger.changeObservers(current, declaration, next, id);
        return Promise.reject(new Error("socket hang up"));
      },
    });
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("socket hang up");
    // The operator sets the observers back, so the next plan makes no change.
    env.observe(changed.length > 0 ? [] : ["obs-a"]);
    env.wrap({
      advanceDeclaration: async (current, next, id) => {
        if (submit) {
          await must(submit)();
          submit = null;
        } else if (anchorReply === "lost") {
          anchorReply = "kept";
          env.fake.loseNextReply = true;
        }
        return env.ledger.advanceDeclaration(current, next, id);
      },
    });
  }

  it.each<["an addition" | "a removal", string[], string[]]>([
    ["an addition", [], ["obs-a"]],
    ["a removal", ["obs-a"], []],
  ])("anchors on the copy that %s made", async (_name, first, changed) => {
    const env = await started(first);
    await late(env, changed);
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
    expect(observersOf(await env.firstEntry())).toEqual([changed]);
    await checkRecorded(env);
    await checkArchived(env);
    // The day keeps the copy's observers; the day after has the configured ones.
    await runThrough(env.ctx, day(2));
    const active = await env.ledger.activeDeclarations(FEED);
    expect(active.map((d) => [d.history?.size, d.observers])).toEqual([["3", first]]);
    await checkArchived(env);
  });

  it("goes on when the reply of that anchor is lost too", async () => {
    const env = await started([]);
    await late(env, ["obs-a"], "lost");
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("socket hang up");
    expect((await secondDay(env))?.anchor).toBeUndefined();
    env.ctx.adapters.ledger = env.ledger;
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
    await runThrough(env.ctx, day(2));
    await checkRecorded(env);
    await checkArchived(env);
  });

  it("leaves the plan as it is when nothing replaced the head", async () => {
    const env = await started([]);
    env.wrap({ advanceDeclaration: () => Promise.reject(new Error("the participant is down")) });
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("the participant is down");
    expect(observersOf(await env.firstEntry())).toEqual([]);
  });
});

describe("a state that only looks like an interrupted observer change", () => {
  /** The second day is published, and the first entry has the changes it had. */
  async function untouched(env: Env, changes: string[][] = []): Promise<void> {
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
    expect(observersOf(await env.firstEntry())).toEqual(changes);
  }

  it("is left alone while the recorded head is active", async () => {
    const env = await started(["obs-a"]);
    const list = env.ledger.activeDeclarations.bind(env.ledger);
    env.wrap({
      activeDeclarations: async (f) =>
        (await list(f)).flatMap((d) => [
          { ...d, contract_id: "00outside", observers: ["obs-a", "obs-x"] },
          d,
        ]),
    });
    await untouched(env);
  });

  it.each([
    ["nothing", () => []],
    [
      "a declaration outside the log",
      (d: { contract_id: string }) => [
        {
          ...d,
          contract_id: "00outside",
          observers: ["obs-x"],
          history: { size: "1", root: "e".repeat(64), previous: null },
        },
      ],
    ],
  ])("is left alone when the ledger client lists %s", async (_what, list) => {
    // For example the head is of a retired package the client does not list.
    const env = await started([]);
    const inner = env.ledger.activeDeclarations.bind(env.ledger);
    env.wrap({ activeDeclarations: async (f) => (await inner(f)).flatMap(list as never) });
    await untouched(env);
  });

  it("is left alone when a slow list still has the declaration a recorded change replaced", async () => {
    const env = await started([]);
    const before = await env.ledger.activeDeclarations(FEED);
    env.observe(["obs-a"]);
    env.ctx.adapters.store = storeWith(env.store, {
      saveStep: async (k, step, output) => {
        if (step === "log") throw new Error("store down");
        return env.store.saveStep(k, step, output);
      },
    });
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("store down");
    env.ctx.adapters.store = env.store;
    env.wrap({ activeDeclarations: async () => before });
    await untouched(env, [["obs-a"]]);
  });
});

describe("a head replaced outside the publisher", () => {
  it.each([
    ["one observer change", [["obs-x"]]],
    ["two", [["obs-x"], []]],
  ])("by %s stops the run before the log step is saved", async (_what, lists) => {
    const env = await started([]);
    const args = must(env.fake.created[0]).args;
    let current = must(env.fake.created[0]).contractId;
    for (const [i, observers] of lists.entries()) {
      const before = must(env.fake.created.at(-1)).args.observers;
      await env.fake.submitAndWaitForTransaction({
        commands: [
          {
            ExerciseCommand: {
              templateId: "#cadf-declaration:Cadf.Declaration:CadfDeclaration",
              contractId: current,
              choice:
                observers.length > 0
                  ? "CadfDeclaration_AddObservers"
                  : "CadfDeclaration_RemoveObservers",
              choiceArgument: observers.length > 0 ? { added: observers } : { removed: before },
            },
          },
        ],
        commandId: `by-hand-${i}`,
        submissionId: `by-hand-${i}`,
        actAs: [args.publisher],
        packageIdSelectionPreference: [],
        transactionFormat: {} as never,
      });
      current = must(env.fake.created.at(-1)).contractId;
    }
    const created = env.fake.created.length;
    const submits = env.fake.submits;
    const error = await runSnapshot(env.ctx, day(1)).catch((e: unknown) => e);
    expect(errorContext(error)).toEqual({ code: "ledger_conflict", step: "log" });
    expect((await secondDay(env))?.log).toBeUndefined();
    expect(env.fake.created).toHaveLength(created);
    expect(env.fake.submits).toBe(submits);
  });
});
