/**
 * Days that a run left decided and not in the feed's log, or with a log entry
 * and not anchored, in every order that a crash or a version before 0.16 can
 * leave. That version let a day enter the log while an earlier one was not in
 * it. The next run finishes them all, and no day enters the log before an
 * earlier one that can still go first.
 */
import { describe, expect, it, vi } from "vitest";
import {
  LogEntryHeldError,
  MemoryStore,
  type Methodology,
  type PublisherContext,
  runCorrection,
  runSnapshot,
  runThrough,
  type Store,
} from "../../src/publisher/index.js";
import { addDays } from "../../src/rules/index.js";
import { type JobDeps, runJob } from "../../src/runtime/index.js";
import { ledgerWith, storeWith } from "../helpers/delegate.js";
import { SMALL_START, smallFeed, smallMethodology } from "../helpers/small-feed.js";

const POINT = "example.com/parts";
const day = (n: number) => addDays(SMALL_START, n);

/**
 * How a run ended: published; decided and not in the log (the ledger was
 * down); its log entry taken and no log step saved; submitted without a reply;
 * anchored and not published.
 */
type End = "published" | "decided" | "reserved" | "planned" | "anchored";

async function setup(listsDates = true) {
  const memory = new MemoryStore();
  const { ctx, clock } = await smallFeed(memory);
  const { incompleteDates: _none, ...plain } = storeWith(memory, {});
  const store: Store = listsDates ? memory : plain;
  ctx.adapters.store = store;
  const fail = () => Promise.reject(new Error("stopped"));

  /** `ctx` with the fault that ends a run at `end`. */
  const failing = (end: End): PublisherContext => {
    const { ledger, archive } = ctx.adapters;
    const adapters = { ...ctx.adapters };
    if (end === "decided") adapters.ledger = ledgerWith(ledger, { activeDeclarations: fail });
    if (end === "planned")
      adapters.ledger = ledgerWith(ledger, { createDeclaration: fail, advanceDeclaration: fail });
    if (end === "reserved")
      adapters.store = storeWith(memory, {
        saveStep: (k, step, output) => (step === "log" ? fail() : memory.saveStep(k, step, output)),
      });
    if (end === "anchored")
      adapters.archive = {
        put: (k, b, t) => (k.includes("/archive/") ? fail() : archive.put(k, b, t)),
      };
    return { ...ctx, adapters };
  };

  /** Runs day `n` as 0.15 did, which looked at no earlier day. */
  const runAsBefore = async (n: number, end: End, methodology: Methodology = ctx.methodology) => {
    clock.set(`${day(n + 1)}T00:31:00Z`);
    const context = failing(end);
    const inner = context.adapters.store;
    context.adapters.store = storeWith(inner, {
      loadSnapshot: async (k) => {
        const state = await memory.loadSnapshot(k);
        return k.date === day(n) || state?.anchor ? state : null;
      },
      loadLog: async (f) => {
        const log = await memory.loadLog(f);
        return end === "decided" ? log.filter((r) => r.contract_id !== null) : log;
      },
    });
    const run = runSnapshot({ ...context, methodology }, day(n));
    if (end === "published") await run;
    else await expect(run).rejects.toThrow("stopped");
  };

  const logged = async () =>
    (await memory.loadLog("small")).map((r) => `${r.key.date} r${r.key.revision}`);
  const job = async (now: string) => {
    const deps: JobDeps = {
      methodology: ctx.methodology,
      effectiveMethodology: async () => ctx.methodology,
      methodologyFor: async () => null,
      context: (methodology) => ({ ...ctx, methodology }),
      alerts: { snapshot() {}, preview() {}, failed() {}, waiting() {} },
    };
    return runJob(deps, new Date(now));
  };
  return { ctx, clock, memory, failing, runAsBefore, logged, job };
}

/** A methodology with one new series, which no day of the tests releases. */
function notReleasedYet(): Methodology {
  const m = smallMethodology();
  const point = m.metrics.find((x) => x.key === POINT) as Methodology["metrics"][number];
  const rule = { ...point.rule, schedule: "quarter_start" as const };
  return { ...m, name: "small-0.2", metrics: [{ ...point, key: "example.com/returns", rule }] };
}

/** Every way three days can have ended: at most one entry is taken and not anchored. */
function everyOrder(): End[][] {
  const ends: End[] = ["published", "decided", "reserved", "planned", "anchored"];
  const all = ends.flatMap((a) => ends.flatMap((b) => ends.map((c) => [a, b, c])));
  return all.filter((days) => {
    const held = days.findIndex((e) => e === "reserved" || e === "planned");
    return held < 0 || days.slice(held + 1).every((e) => e === "decided");
  });
}

/** The log when every unfinished day entered it as early as it could. */
function expectedLog(days: End[]): string[] {
  const dates = days.map((_end, i) => day(i + 1));
  const inLog = dates.filter((_d, i) => days[i] !== "decided");
  const after = dates.filter((_d, i) => days[i] === "decided");
  return [day(0), ...inLog, ...after, day(4)].map((d) => `${d} r1`);
}

describe.each([
  ["with Store.incompleteDates", true],
  ["without it", false],
])("days left unfinished, a store %s", (_how, listsDates) => {
  it.each(everyOrder().map((days) => [days.join(", "), days] as const))(
    "are finished by the next run: %s",
    async (_name, days) => {
      for (const how of ["runJob", "runThrough"] as const) {
        const env = await setup(listsDates);
        await runSnapshot(env.ctx, day(0));
        for (const [i, end] of days.entries()) await env.runAsBefore(i + 1, end);
        const now = `${day(5)}T00:31:00Z`;
        env.clock.set(now);
        if (how === "runJob") await env.job(now);
        else await runThrough(env.ctx, day(4));
        expect(await env.logged()).toEqual(expectedLog(days));
        expect(env.memory.list("small").every((s) => s.publish)).toBe(true);
      }
    },
  );

  it("a decided day waits, on resume too, for an earlier one that is not in the log", async () => {
    const env = await setup(listsDates);
    await runSnapshot(env.ctx, day(0));
    await env.runAsBefore(1, "decided");
    await env.runAsBefore(2, "decided");
    const error = await runSnapshot(env.ctx, day(2)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LogEntryHeldError);
    expect(String(error)).toContain(
      `snapshot ${day(1)} r1 is decided and not in the feed's log; finish it before ${day(2)} r1`,
    );
    expect(await env.logged()).toEqual([`${day(0)} r1`]);
    await runSnapshot(env.ctx, day(1));
    await runSnapshot(env.ctx, day(2));
    expect(await env.logged()).toEqual([0, 1, 2].map((n) => `${day(n)} r1`));
  });

  it.each([
    ["the first day of the feed", 0],
    ["a later day", 1],
  ])("is found behind a day decided with no items: %s", async (_which, first) => {
    const env = await setup(listsDates);
    if (first > 0) await runSnapshot(env.ctx, day(0));
    await env.runAsBefore(first, "decided");
    await env.runAsBefore(first + 1, "published", notReleasedYet());
    env.clock.set(`${day(first + 3)}T00:31:00Z`);
    await expect(runSnapshot(env.ctx, day(first + 2))).rejects.toThrow(
      `snapshot ${day(first)} r1 is decided and not in the feed's log`,
    );
    // Also for a host that states no start.
    const { feedStart: _none, ...config } = env.ctx.config;
    await expect(runSnapshot({ ...env.ctx, config }, day(first + 2))).rejects.toThrow(
      LogEntryHeldError,
    );
    expect(
      await env.memory.loadSnapshot({ feed_id: "small", date: day(first + 2), revision: 1 }),
    ).toBeNull();
    await runSnapshot(env.ctx, day(first));
    await runSnapshot(env.ctx, day(first + 2));
  });

  it.each([0, 1])(
    "is found though no series it holds is listed any more, day %i",
    async (first) => {
      const env = await setup(listsDates);
      if (first > 0) await runSnapshot(env.ctx, day(0));
      await env.runAsBefore(first, "decided");
      await env.runAsBefore(first + 1, "published", notReleasedYet());
      const ctx = { ...env.ctx, methodology: notReleasedYet() };
      env.clock.set(`${day(first + 3)}T00:31:00Z`);
      await expect(runSnapshot(ctx, day(first + 2))).rejects.toThrow(LogEntryHeldError);
      await runSnapshot(env.ctx, day(first));
      await runSnapshot(ctx, day(first + 2));
    },
  );

  it("is found when it was decided after a check that had passed", async () => {
    const env = await setup(listsDates);
    await runSnapshot(env.ctx, day(0));
    // Day 2 starts while day 1 was never run, and is not decided.
    env.clock.set(`${day(3)}T00:31:00Z`);
    const { sources } = env.ctx.adapters;
    env.ctx.adapters.sources = {};
    await expect(runSnapshot(env.ctx, day(2))).rejects.toThrow();
    env.ctx.adapters.sources = sources;
    await expect(runSnapshot(env.failing("decided"), day(1))).rejects.toThrow("stopped");
    await expect(runSnapshot(env.ctx, day(2))).rejects.toThrow(LogEntryHeldError);
  });

  it.each([0, 1])(
    "is found when day %i was removed from the store and decided again",
    async (n) => {
      const env = await setup(listsDates);
      if (n > 0) await runSnapshot(env.ctx, day(0));
      await env.runAsBefore(n, "published", notReleasedYet());
      env.clock.set(`${day(n + 2)}T00:31:00Z`);
      const { sources } = env.ctx.adapters;
      env.ctx.adapters.sources = {};
      await expect(runSnapshot(env.ctx, day(n + 1))).rejects.toThrow("source");
      env.ctx.adapters.sources = sources;
      const state = env.memory.export();
      env.memory.restore({
        ...state,
        snapshots: state.snapshots.filter((s) => s.key.date !== day(n)),
      });
      await expect(runSnapshot(env.failing("decided"), day(n))).rejects.toThrow("stopped");
      await expect(runSnapshot(env.ctx, day(n + 1))).rejects.toThrow(LogEntryHeldError);
    },
  );

  it("is found from an earlier feed start than the check before it had", async () => {
    const env = await setup(listsDates);
    await env.runAsBefore(0, "decided");
    await env.runAsBefore(1, "published", notReleasedYet());
    env.clock.set(`${day(3)}T00:31:00Z`);
    const ctx = { ...env.ctx, methodology: notReleasedYet() };
    const later = {
      ...ctx,
      config: { ...ctx.config, feedStart: day(1) },
      adapters: { ...ctx.adapters, sources: {} },
    };
    await expect(runSnapshot(later, day(2))).rejects.toThrow("source");
    await expect(runSnapshot(ctx, day(2))).rejects.toThrow(LogEntryHeldError);
  });

  it("does not hide what is wrong with a methodology built in code", async () => {
    const env = await setup(listsDates);
    await env.runAsBefore(0, "published", notReleasedYet());
    const { metrics: _none, ...broken } = env.ctx.methodology;
    env.clock.set(`${day(2)}T00:31:00Z`);
    const run = runSnapshot({ ...env.ctx, methodology: broken as Methodology }, day(1));
    await expect(run).rejects.toMatchObject({ code: "methodology_invalid" });
  });

  it("runThrough finishes the first day though the clock is back before its end", async () => {
    const env = await setup(listsDates);
    await env.runAsBefore(0, "anchored");
    const done = await runThrough(env.ctx, day(-1));
    expect(done.map((s) => [s.key.date, s.status])).toEqual([[day(0), "published"]]);
    expect(await runThrough(env.ctx, day(-1))).toEqual([]);
  });

  it.each([
    ["the first day of the feed", 0],
    ["a day in the log", 1],
  ])(
    "are looked for with as few reads after many days with no items since %s",
    async (_which, first) => {
      const { ctx, clock, memory } = await setup(listsDates);
      if (first > 0) await runSnapshot(ctx, day(0));
      const reads = vi.spyOn(memory, "loadSnapshot");
      const perDay: number[] = [];
      for (let n = first; n < 12; n++) {
        clock.set(`${day(n + 1)}T00:31:00Z`);
        reads.mockClear();
        await runSnapshot({ ...ctx, methodology: notReleasedYet() }, day(n));
        perDay.push(reads.mock.calls.length);
      }
      const empty = memory.list("small").filter((s) => s.decide?.items.length === 0);
      expect(empty).toHaveLength(perDay.length);
      expect(perDay.at(-1)).toBe(perDay[1]);
    },
  );

  it("does not wait for a day that a later day in the log went past", async () => {
    const env = await setup(listsDates);
    await runSnapshot(env.ctx, day(0));
    await env.runAsBefore(1, "decided");
    await env.runAsBefore(2, "published");
    env.clock.set(`${day(4)}T00:31:00Z`);
    await runSnapshot(env.ctx, day(3));
    await runSnapshot(env.ctx, day(1));
    expect(await env.logged()).toEqual([0, 2, 3, 1].map((n) => `${day(n)} r1`));
  });

  it("an earlier day still goes first when a day after both is in the log", async () => {
    const env = await setup(listsDates);
    await runSnapshot(env.ctx, day(0));
    await env.runAsBefore(1, "decided");
    await env.runAsBefore(2, "decided");
    await env.runAsBefore(3, "published");
    await expect(runSnapshot(env.ctx, day(2))).rejects.toThrow(LogEntryHeldError);
  });

  it.each(["runJob", "runThrough"] as const)(
    "%s finishes a day with its log entry before the others, though the clock is back before its end",
    async (how) => {
      const env = await setup(listsDates);
      await runSnapshot(env.ctx, day(0));
      await env.runAsBefore(1, "decided");
      await env.runAsBefore(2, "planned");
      // Set back by three hours: the last full day is day 1.
      const now = `${day(2)}T21:31:00Z`;
      env.clock.set(now);
      // Decided at 00:31 the day after, a time that has to come before anything is anchored.
      await expect(env.job(now)).rejects.toThrow("that time has not come");
      env.clock.set(`${day(3)}T00:31:00Z`);
      if (how === "runJob") {
        const { snapshots } = await env.job(now);
        expect(snapshots.map((s) => s.date)).toEqual([day(2), day(1)]);
      } else {
        const done = await runThrough(env.ctx, day(1));
        expect(done.map((s) => s.key.date)).toEqual([day(2), day(1)]);
      }
      expect(await env.logged()).toEqual([0, 2, 1].map((n) => `${day(n)} r1`));
    },
  );

  it.each(["reserved", "planned", "anchored"] as const)(
    "are finished after a correction that is %s",
    async (end) => {
      for (const correctionFirst of [true, false]) {
        const env = await setup(listsDates);
        await runSnapshot(env.ctx, day(0));
        const correct = async () => {
          const context = env.failing(end);
          // Version 0.15 did not look at the later days.
          context.adapters.store = storeWith(context.adapters.store, {
            latestDecidedDate: async () => null,
          });
          await expect(runCorrection(context, day(0), [POINT])).rejects.toThrow("stopped");
        };
        if (correctionFirst) await correct();
        await env.runAsBefore(1, "decided");
        await env.runAsBefore(2, "decided");
        if (!correctionFirst) await correct();
        env.clock.set(`${day(4)}T00:31:00Z`);
        await env.job(`${day(4)}T00:31:00Z`);
        expect(await env.logged()).toEqual([
          `${day(0)} r1`,
          `${day(0)} r2`,
          ...[1, 2, 3].map((n) => `${day(n)} r1`),
        ]);
        expect(env.memory.list("small").every((s) => s.publish)).toBe(true);
      }
    },
  );
});
