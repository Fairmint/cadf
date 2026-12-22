/**
 * `released_at` against the clocks: what is refused before it is decided or
 * anchored, because readers would refuse it for good, and what goes on after
 * a clock that ran far ahead. Each story ends in the checks readers make.
 */
import { describe, expect, it, vi } from "vitest";
import {
  CorrectionTooEarlyError,
  errorContext,
  ManualClock,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type PublisherContext,
  PublisherError,
  ReleaseTooEarlyError,
  runCorrection,
  runSnapshot,
  runThrough,
  type SnapshotState,
} from "../../src/publisher/index.js";
import { addDays } from "../../src/rules/index.js";
import { releaseProblems } from "../../src/validate/checks.js";
import { flowSeriesProblems, type SeriesSnapshot } from "../../src/validate/index.js";
import { ledgerWith, storeWith } from "../helpers/delegate.js";
import { smallFeed, smallMethodology } from "../helpers/small-feed.js";

const POINT = "example.com/parts";
const FLOW = "example.com/moves";

type Schedule = Methodology["metrics"][number]["rule"]["schedule"];

/** The small feed's methodology, each series on the given schedule or left out. */
function scheduled(name: string, schedules: Record<string, Schedule>): Methodology {
  const m = smallMethodology();
  return {
    ...m,
    name,
    metrics: m.metrics.flatMap((x) => {
      const schedule = schedules[x.key];
      return schedule === undefined ? [] : [{ ...x, rule: { ...x.rule, schedule } }];
    }),
  };
}

/** The feed with a ledger clock that is right and a local one that need not be. */
async function setup(methodology = smallMethodology(), tellsTime = false) {
  const store = new MemoryStore();
  const ledgerClock = new ManualClock("2026-12-01T00:00:00Z");
  const ledger = new MemoryLedger(ledgerClock);
  const { ctx, clock } = await smallFeed(store, {
    ledger: tellsTime ? ledgerWith(ledger, { now: async () => ledgerClock.now() }) : ledger,
  });
  ctx.methodology = methodology;
  const env = {
    ctx,
    clock,
    store,
    ledger,
    methodologies: [methodology],
    /** Sets both clocks to `now`, the local one to `local` when given. */
    at(now: string, local = now) {
      ledgerClock.set(now);
      clock.set(local);
    },
    use(m: Methodology) {
      env.methodologies.push(m);
      ctx.methodology = m;
    },
  };
  return env;
}
type Env = Awaited<ReturnType<typeof setup>>;

/** What readers find wrong with the feed: the series checks, and each item's own times. */
function problemsOf(env: Env): string[] {
  const archives = new Map<string, SeriesSnapshot[]>();
  const items: string[] = [];
  for (const { key, sign, anchor } of env.store.list("small")) {
    if (!sign || !anchor) continue;
    for (const item of sign.items)
      items.push(...releaseProblems(item).errors.map((e) => `${item.item_id}: ${e}`));
    const { record_time } = anchor;
    const snapshot = {
      revision: String(key.revision),
      declaration: { record_time },
      items: sign.items,
    };
    archives.set(key.date, [...(archives.get(key.date) ?? []), snapshot]);
  }
  const { errors } = flowSeriesProblems({
    archives,
    snapshotDates: [...archives.keys()],
    methodology: (url) => env.methodologies.find((m) => url.endsWith(`/${m.name}`)) ?? null,
  });
  return [...items, ...errors.map((e) => `${e.subject}: ${e.message}`)];
}

async function failure(run: Promise<unknown>): Promise<Error> {
  const error = await run.then(
    () => null,
    (e: unknown) => e as Error,
  );
  if (error === null) throw new Error("expected the run to fail");
  return error;
}

/** `run` is refused at its decide step, to be tried again, and saves no decision. */
async function refused(env: Env, date: string, ctx: PublisherContext = env.ctx): Promise<string> {
  const error = await failure(runSnapshot(ctx, date));
  expect(error).toBeInstanceOf(ReleaseTooEarlyError);
  expect(error).not.toBeInstanceOf(PublisherError);
  expect(errorContext(error)).toEqual({ code: "release_too_early", step: "decide" });
  const state = await env.store.loadSnapshot({ feed_id: "small", date, revision: 1 });
  expect(state?.compute).toBeDefined();
  expect(state?.decide).toBeUndefined();
  return error.message;
}

/** Takes a snapshot out of the store, as an operator does by hand. */
function remove(store: MemoryStore, date: string, revision: number): void {
  const state = store.export();
  state.snapshots = state.snapshots.filter(
    (s) => s.key.date !== date || s.key.revision !== revision,
  );
  store.restore(state);
}

describe("a flow's release while the clock is behind its last release", () => {
  it("waits until that time, and the series is sound", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-03T00:31:00Z", "2026-12-02T00:30:59Z");
    expect(await refused(env, "2026-12-02")).toContain(
      `the clock reads 2026-12-02T00:30:59Z: ${FLOW} was last released at 2026-12-02T00:31:00Z`,
    );
    // The same second is enough: days published in one run share it.
    env.at("2026-12-03T00:31:00Z", "2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02");
    expect(problemsOf(env)).toEqual([]);
  });

  it("waits however far behind the clock is, when the last release was right", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-03T00:31:00Z", "1970-01-01T00:00:00Z");
    await refused(env, "2026-12-02");
  });

  it("does not hold back a feed of points", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: "daily" }));
    env.at("2026-12-02T00:31:00Z", "2026-12-02T05:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-02T00:32:00Z");
    expect((await runSnapshot(env.ctx, "2026-12-02")).status).toBe("published");
  });
});

describe("a flow's release after one stated far in the future", () => {
  it("waits when that time comes within a day", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2026-12-04T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-03T00:31:00Z");
    await refused(env, "2026-12-02");
    env.at("2026-12-04T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02");
    const wrong = "small:example.com/";
    // Only the items the fast clock released are refused.
    expect(problemsOf(env).filter((p) => !p.startsWith(wrong))).toEqual([]);
    expect(problemsOf(env).every((p) => p.includes(":2026-12-01: released_at"))).toBe(true);
  });

  it("goes on at the true time when it is further off, and only that step is reported", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2036-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    for (const day of ["02", "03"]) {
      env.at(`2026-12-0${Number(day) + 1}T00:31:00Z`);
      await runSnapshot(env.ctx, `2026-12-${day}`);
    }
    const later = problemsOf(env).filter((p) => !p.includes(":2026-12-01: "));
    expect(later).toEqual([
      expect.stringMatching(/:2026-12-02: flow .* before the previous release at 2036-12-02/),
    ]);
  });

  it("waits when only another series of that date was dated wrong at the same second", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-02T09:00:00Z", "2026-12-12T00:00:00Z");
    await runCorrection(env.ctx, "2026-12-01", [POINT]);
    // The flow's own correction is right: that time has come.
    env.at("2026-12-12T00:00:00Z");
    await runCorrection(env.ctx, "2026-12-01", [FLOW]);
    env.at("2026-12-12T00:31:00Z", "2026-12-03T00:31:00Z");
    await refused(env, "2026-12-02");
  });
});

/** `state` of a day before `date`, as if its items had been released long ago. */
function releasedLongAgo(state: SnapshotState | null, date: string): SnapshotState | null {
  if (!state?.decide || state.key.date >= date) return state;
  const items = state.decide.items.map((item) => ({
    ...item,
    release: { ...item.release, released_at: "2026-11-01T00:00:00Z" },
  }));
  return { ...state, decide: { ...state.decide, items } };
}

it("reads the store as often for many flows as for one", async () => {
  const reads = async (flows: number) => {
    const small = smallMethodology();
    const metrics = small.metrics.flatMap((m) =>
      m.kind === "flow"
        ? Array.from({ length: flows }, (_, i) => ({ ...m, dimensions: { part: `p${i}` } }))
        : [m],
    );
    const env = await setup({ ...small, metrics });
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-03T00:31:00Z");
    const load = vi.spyOn(env.store, "loadSnapshot");
    const log = vi.spyOn(env.store, "loadLog");
    await runSnapshot(env.ctx, "2026-12-02");
    return [load.mock.calls.length, log.mock.calls.length];
  };
  expect(await reads(20)).toEqual(await reads(1));
});

describe("a flow's release after releases an earlier version dated back", () => {
  /** Corrects the flow of `date` with the clocks at `at`, as a version before 0.15: without a comparison. */
  async function correctedAt(env: Env, date: string, local: string, now: string) {
    env.at(now, local);
    const { store } = env.ctx.adapters;
    env.ctx.adapters.store = storeWith(store, {
      loadSnapshot: async (key) => releasedLongAgo(await store.loadSnapshot(key), addDays(date, 1)),
    });
    await runCorrection(env.ctx, date, [FLOW]);
    env.ctx.adapters.store = store;
  }

  it("waits for the time of the item before it, not only of its correction", async () => {
    const env = await setup();
    const daily = env.ctx.methodology;
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.use(scheduled("small-0.2", { [FLOW]: "quarter_start", [POINT]: "daily" }));
    env.at("2026-12-03T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02");
    env.ctx.methodology = daily;
    await correctedAt(env, "2026-12-01", "2026-12-02T00:30:00Z", "2026-12-03T01:00:00Z");
    // Between the correction's time and that of the item before, which repeats the first.
    env.at("2026-12-04T00:31:00Z", "2026-12-02T00:30:30Z");
    expect(await refused(env, "2026-12-03")).toContain("was last released at 2026-12-02T00:31:00Z");
    env.at("2026-12-04T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-03");
  });

  it("waits for the last of its corrections that states the time, not the first", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2026-12-20T00:00:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    await correctedAt(env, "2026-12-01", "2026-12-02T01:00:00Z", "2026-12-02T01:00:00Z");
    // The clocks reach the time of the first.
    await correctedAt(env, "2026-12-01", "2026-12-20T00:00:00Z", "2026-12-20T00:00:00Z");
    env.at("2026-12-20T00:31:00Z", "2026-12-18T00:00:00Z");
    expect(await refused(env, "2026-12-02")).toContain("was last released at 2026-12-20T00:00:00Z");
  });
});

describe("a release while the clock is a little ahead of the ledger's", () => {
  it("states the ledger's time, so it is not after its record time", async () => {
    const env = await setup(smallMethodology(), true);
    env.at("2026-12-02T00:31:00Z", "2026-12-02T00:31:02Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-02T09:00:00Z", "2026-12-02T09:00:01Z");
    await runCorrection(env.ctx, "2026-12-01", [FLOW, POINT]);
    // Behind the ledger's, its own time is right.
    env.at("2026-12-03T00:31:05Z", "2026-12-03T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02");
    const times = env.store
      .export()
      .snapshots.map((s) => s.decide?.items.map((i) => i.release.released_at));
    expect(times.map((x) => new Set(x))).toEqual([
      new Set(["2026-12-02T00:31:00Z"]),
      new Set(["2026-12-02T09:00:00Z"]),
      new Set(["2026-12-03T00:31:00Z"]),
    ]);
    expect(problemsOf(env)).toEqual([]);
  });
});

describe("a flow's correction in the second of its release, by a clock that is a little ahead", () => {
  it("is refused before it opens a revision", async () => {
    const env = await setup(smallMethodology(), true);
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-02T00:31:00Z", "2026-12-02T00:31:01Z");
    const error = await failure(runCorrection(env.ctx, "2026-12-01", [FLOW]));
    expect(error).toBeInstanceOf(CorrectionTooEarlyError);
    expect(
      await env.store.loadSnapshot({ feed_id: "small", date: "2026-12-01", revision: 2 }),
    ).toBe(null);
    env.at("2026-12-02T00:31:01Z");
    await runCorrection(env.ctx, "2026-12-01", [FLOW]);
    expect(problemsOf(env)).toEqual([]);
  });
});

describe("a correction of a flow whose release time is far ahead", () => {
  it("is refused, not kept waiting, so the date's other series can be corrected", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2036-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-02T00:41:00Z");
    const error = await failure(runCorrection(env.ctx, "2026-12-01", [POINT, FLOW]));
    expect(error).toBeInstanceOf(PublisherError);
    expect(errorContext(error).code).toBe("correction_refused");
    expect(error.message).toContain(`${FLOW}:all:2026-12-01 says it was released at 2036-12-02`);
    const r2 = { feed_id: "small", date: "2026-12-01", revision: 2 };
    expect(await env.store.loadSnapshot(r2)).toBeNull();
    await runCorrection(env.ctx, "2026-12-01", [POINT]);
  });

  it("waits when that time was right and only the clock is far behind now", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-02T06:00:00Z", "1970-01-01T00:00:00Z");
    expect(await failure(runCorrection(env.ctx, "2026-12-01", [FLOW]))).toBeInstanceOf(
      CorrectionTooEarlyError,
    );
  });
});

describe("a held item whose release time has not come", () => {
  it("is refused for a point, until a correction of its date puts the time right", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: "quarter_start" }));
    env.at("2027-01-01T00:31:00Z", "2036-01-01T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-31");
    env.at("2027-01-02T00:31:00Z");
    expect(await refused(env, "2027-01-01")).toContain(`correct ${POINT} on 2026-12-31`);
    await runCorrection(env.ctx, "2026-12-31", [POINT]);
    await runSnapshot(env.ctx, "2027-01-01");
    // The first item stays wrong; the correction replaces it, and the hold repeats that one.
    expect(problemsOf(env)).toEqual([
      expect.stringMatching(/:2026-12-31: released_at 2036-01-01T00:31:00Z is after/),
    ]);
  });

  it("is refused for a flow, and the feed goes on without it until its next release", async () => {
    const both = { [POINT]: "daily", [FLOW]: "quarter_start" } as const;
    const env = await setup(scheduled("small-0.1", both));
    env.at("2027-01-01T00:31:00Z", "2036-01-01T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-31");
    env.at("2027-01-02T00:31:00Z");
    expect(await refused(env, "2027-01-01")).toContain('docs/operating.md, "Clocks"');
    env.use(scheduled("small-0.2", { [POINT]: "daily" }));
    await runSnapshot(env.ctx, "2027-01-01");
    // Listed again for a day its schedule releases on: one period covers the days between.
    env.use(scheduled("small-0.3", both));
    env.at("2027-04-01T00:31:00Z");
    const { state } = await runSnapshot(env.ctx, "2027-03-31");
    expect(state.sign?.items.find((i) => i.metric === FLOW)).toMatchObject({
      period_start: "2027-01-01T00:00:00Z",
      period_end: "2027-04-01T00:00:00Z",
    });
    expect(problemsOf(env).filter((p) => !p.includes(":2026-12-31: "))).toEqual([
      expect.stringMatching(/:2027-03-31: flow .* before the previous release/),
    ]);
  });

  it("is judged by the ledger's clock when it tells the time", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: "quarter_start" }), true);
    env.at("2027-01-01T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-31");
    // Only the local clock is behind: the item is recorded after the time it states.
    env.at("2027-01-02T00:31:00Z", "2027-01-01T00:00:00Z");
    expect((await runSnapshot(env.ctx, "2027-01-01")).status).toBe("published");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is judged by the local clock when the ledger's answer is no time", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: "quarter_start" }));
    env.at("2027-01-01T00:31:00Z", "2027-01-02T01:31:00Z");
    await runSnapshot(env.ctx, "2026-12-31");
    env.at("2027-01-02T00:31:00Z");
    const now = async () => new Date(Number.NaN);
    env.ctx.adapters.ledger = ledgerWith(env.ledger, { now });
    expect(await refused(env, "2027-01-01")).toContain("released at 2027-01-02T01:31:00Z");
  });

  it("is refused a second before that time by the ledger's clock", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: "quarter_start" }), true);
    // The first day is released while the ledger cannot tell the time.
    const telling = env.ctx.adapters.ledger;
    env.ctx.adapters.ledger = env.ledger;
    env.at("2027-01-01T00:31:00Z", "2027-01-01T00:31:01Z");
    await runSnapshot(env.ctx, "2026-12-31");
    env.ctx.adapters.ledger = telling;
    expect(await refused(env, "2027-01-01")).toContain("released at 2027-01-01T00:31:01Z");
    env.at("2027-01-01T00:31:01Z");
    await runSnapshot(env.ctx, "2027-01-01");
    expect(problemsOf(env).filter((p) => !p.includes(":2026-12-31: "))).toEqual([]);
  });

  it("asks the ledger for the time once, however many items are held", async () => {
    const held = { [POINT]: "quarter_start", [FLOW]: "quarter_start" } as const;
    const env = await setup(scheduled("small-0.1", held));
    env.at("2027-01-01T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-31");
    let asked = 0;
    env.at("2027-01-02T00:31:00Z");
    env.ctx.adapters.ledger = ledgerWith(env.ctx.adapters.ledger, {
      now: async () => {
        asked++;
        return env.clock.now();
      },
    });
    await runSnapshot(env.ctx, "2027-01-01");
    // For the local clock before the sources are asked and before the decision, and once for the held items.
    expect(asked).toBe(3);
  });
});

describe("a snapshot decided while the clock ran ahead, and not anchored", () => {
  /** Decides 2026-12-01 at the local time `local`; the ledger is down at `call`. */
  async function decided(local: string, call: "activeDeclarations" | "createDeclaration") {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", local);
    const up = env.ctx.adapters.ledger;
    env.ctx.adapters.ledger = ledgerWith(up, {
      [call]: async () => {
        throw new Error("ledger down");
      },
    });
    await expect(runSnapshot(env.ctx, "2026-12-01")).rejects.toThrow("ledger down");
    env.ctx.adapters.ledger = up;
    env.at("2026-12-02T00:41:00Z");
    return env;
  }

  it.each([
    ["no log entry", "activeDeclarations", "log"],
    ["its log entry", "createDeclaration", "anchor"],
  ] as const)("is anchored once its time has come (%s)", async (_how, call, step) => {
    const env = await decided("2026-12-02T01:31:00Z", call);
    const error = await failure(runSnapshot(env.ctx, "2026-12-01"));
    expect(error).toBeInstanceOf(ReleaseTooEarlyError);
    expect(errorContext(error)).toEqual({ code: "release_too_early", step });
    expect(env.ledger.declarations).toEqual([]);
    env.at("2026-12-02T01:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is not anchored a second before its time by the ledger's clock", async () => {
    const env = await decided("2026-12-02T00:41:01Z", "createDeclaration");
    const now = async () => new Date("2026-12-02T00:41:00Z");
    env.ctx.adapters.ledger = ledgerWith(env.ledger, { now });
    expect(await failure(runSnapshot(env.ctx, "2026-12-01"))).toBeInstanceOf(ReleaseTooEarlyError);
    expect(env.ledger.declarations).toEqual([]);
    env.ctx.adapters.ledger = env.ledger;
    env.at("2026-12-02T00:41:01Z");
    await runSnapshot(env.ctx, "2026-12-01");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is judged by the local clock when the ledger's answer is no time", async () => {
    const env = await decided("2026-12-02T01:31:00Z", "createDeclaration");
    const now = async () => new Date(Number.NaN);
    env.ctx.adapters.ledger = ledgerWith(env.ledger, { now });
    expect(await failure(runSnapshot(env.ctx, "2026-12-01"))).toBeInstanceOf(ReleaseTooEarlyError);
    expect(env.ledger.declarations).toEqual([]);
  });

  it("is never anchored early without a log entry; removed from the store, it is decided again", async () => {
    const env = await decided("2036-12-02T00:31:00Z", "activeDeclarations");
    await expect(runSnapshot(env.ctx, "2026-12-01")).rejects.toThrow(
      "remove snapshot 2026-12-01 r1, and any later day without a log entry, from the store",
    );
    remove(env.store, "2026-12-01", 1);
    await runSnapshot(env.ctx, "2026-12-01");
    expect(problemsOf(env)).toEqual([]);
  });

  it("goes on with a log entry when its time is more than a day off, and reports it", async () => {
    const env = await decided("2036-12-02T00:31:00Z", "createDeclaration");
    const { warnings } = await runSnapshot(env.ctx, "2026-12-01");
    expect(warnings?.map((w) => w.code)).toEqual(["released_after_record"]);
  });
});

describe("a day an earlier version decided with the clock behind its last release", () => {
  const LAST = "2026-12-02T00:31:00Z";
  const EARLIER = "2026-12-02T00:30:59Z";

  /** Decides `date` released at `time`, whatever was released before; not in the log unless `entered`. */
  async function decideAt(env: Env, date: string, time: string, entered = false) {
    const ends = `${addDays(date, 1)}T00:31:00Z`;
    env.at(ends, time);
    const { ledger, store } = env.ctx.adapters;
    const down = () => Promise.reject(new Error("ledger down"));
    const faulty = entered ? { advanceDeclaration: down } : { activeDeclarations: down };
    env.ctx.adapters.ledger = ledgerWith(ledger, faulty);
    // As a version that did not compare the two times.
    env.ctx.adapters.store = storeWith(store, {
      loadPreviousRelease: async (...a) => {
        const previous = await store.loadPreviousRelease(...a);
        return previous && { ...previous, released_at: "2026-12-01T00:00:00Z" };
      },
      loadSnapshot: async (key) => releasedLongAgo(await store.loadSnapshot(key), date),
    });
    await expect(runSnapshot(env.ctx, date)).rejects.toThrow("ledger down");
    Object.assign(env.ctx.adapters, { ledger, store });
    env.at(ends);
  }

  /** 2026-12-02 released at `time`, after a release at `last`; not in the log unless `entered`. */
  async function decidedAt(time: string, { last = LAST, entered = false } = {}) {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", last);
    await runSnapshot(env.ctx, "2026-12-01");
    await decideAt(env, "2026-12-02", time, entered);
    return env;
  }

  it("is refused before it takes a log entry; removed from the store, it is decided again", async () => {
    const env = await decidedAt(EARLIER);
    const error = await failure(runSnapshot(env.ctx, "2026-12-02"));
    expect(error).toMatchObject({ name: "PublisherError", code: "release_too_early" });
    expect(error.message).toContain(
      `${FLOW} at ${EARLIER}, before the release before it (${LAST})`,
    );
    expect(error.message).toContain(
      "remove snapshot 2026-12-02 r1, and any later day without a log entry, from the store",
    );
    expect(await env.store.loadLog("small")).toHaveLength(1);
    remove(env.store, "2026-12-02", 1);
    await runSnapshot(env.ctx, "2026-12-02");
    expect(problemsOf(env)).toEqual([]);
  });

  it("goes on when it was released in the same second", async () => {
    const env = await decidedAt(LAST);
    await runSnapshot(env.ctx, "2026-12-02");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is finished when it has its log entry, since every later snapshot waits for it", async () => {
    const env = await decidedAt(EARLIER, { entered: true });
    expect((await runSnapshot(env.ctx, "2026-12-02")).status).toBe("published");
  });

  it.each([
    ["before its last release", EARLIER],
    ["far in the future", "2027-01-10T00:00:00Z"],
  ])("is finished after a later day went past it in the log, released %s", async (_when, time) => {
    const env = await decidedAt(time);
    env.at("2026-12-04T00:31:00Z");
    const { store } = env.ctx.adapters;
    // Version 0.15 did not look at the days before, nor compare the release times.
    env.ctx.adapters.store = storeWith(store, {
      loadSnapshot: async (k) => (k.date === "2026-12-02" ? null : store.loadSnapshot(k)),
      loadPreviousRelease: async (...a) => {
        const previous = await store.loadPreviousRelease(...a);
        return previous && { ...previous, released_at: LAST };
      },
    });
    await runSnapshot(env.ctx, "2026-12-03");
    env.ctx.adapters.store = store;
    env.at("2026-12-05T00:31:00Z");
    const done = await runThrough(env.ctx, "2026-12-04");
    expect(done.map((s) => [s.key.date, s.status])).toEqual([
      ["2026-12-02", "published"],
      ["2026-12-04", "published"],
    ]);
  });

  it("waits for the day before when that one is submitted and not known to be anchored", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2027-01-10T00:00:00Z");
    const { ledger, store } = env.ctx.adapters;
    const lost = async () => {
      throw new Error("no reply");
    };
    env.ctx.adapters.ledger = ledgerWith(ledger, { createDeclaration: lost });
    await expect(runSnapshot(env.ctx, "2026-12-01")).rejects.toThrow("no reply");
    env.at("2026-12-03T00:31:00Z");
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      activeDeclarations: () => Promise.reject(new Error("ledger down")),
    });
    // As a version that decided a day while the one before it held an entry.
    env.ctx.adapters.store = storeWith(store, {
      loadLog: async () => [],
      loadSnapshot: async (k) => (k.date === "2026-12-01" ? null : store.loadSnapshot(k)),
      loadPreviousRelease: async (...a) => {
        const previous = await store.loadPreviousRelease(...a);
        return previous && { ...previous, released_at: "2026-12-02T00:31:00Z" };
      },
    });
    await expect(runSnapshot(env.ctx, "2026-12-02")).rejects.toThrow("ledger down");
    Object.assign(env.ctx.adapters, { ledger, store });
    const error = await failure(runSnapshot(env.ctx, "2026-12-02"));
    expect(error).toMatchObject({ code: "log_entry_held" });
    await runSnapshot(env.ctx, "2026-12-01");
    expect((await runSnapshot(env.ctx, "2026-12-02")).status).toBe("published");
  });

  it("is refused when a day between them did not list the flow", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", LAST);
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-03T00:31:00Z");
    const { methodology } = env.ctx;
    const metrics = methodology.metrics.filter((m) => m.kind !== "flow");
    await runSnapshot(
      { ...env.ctx, methodology: { ...methodology, name: "small-0.2", metrics } },
      "2026-12-02",
    );
    await decideAt(env, "2026-12-03", EARLIER);
    const error = await failure(runSnapshot(env.ctx, "2026-12-03"));
    expect(error).toMatchObject({ name: "PublisherError", code: "release_too_early" });
    remove(env.store, "2026-12-03", 1);
    await runSnapshot(env.ctx, "2026-12-03");
    expect(problemsOf(env)).toEqual([]);
  });

  it("goes on after a release whose own time is wrong and far off, as when it is decided", async () => {
    const env = await decidedAt(EARLIER, { last: "2027-01-10T00:00:00Z" });
    expect((await runSnapshot(env.ctx, "2026-12-02")).status).toBe("published");
  });

  it("is compared with the item before it, not with a correction recorded since", async () => {
    const env = await decidedAt("2026-12-03T00:31:00Z");
    env.at("2026-12-03T06:00:00Z");
    // Version 0.15 did not wait for the later day.
    const { store } = env.ctx.adapters;
    env.ctx.adapters.store = storeWith(store, { latestDecidedDate: async () => null });
    await runCorrection(env.ctx, "2026-12-01", [FLOW]);
    env.ctx.adapters.store = store;
    await runSnapshot(env.ctx, "2026-12-02");
    expect(problemsOf(env)).toEqual([]);
  });
});

describe("a decided day that holds a release corrected since", () => {
  /** 2026-12-02 holds the releases of 2026-12-01 and is not in the log; that day is then corrected. */
  async function heldAndCorrected() {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.use(scheduled("small-0.2", { [POINT]: "quarter_start", [FLOW]: "quarter_start" }));
    env.at("2026-12-03T00:31:00Z");
    const { ledger, store } = env.ctx.adapters;
    const down = () => Promise.reject(new Error("ledger down"));
    const correct = async () => {
      env.use(smallMethodology());
      // Version 0.15 let the day be decided while this correction had no reply.
      env.ctx.adapters.store = storeWith(store, { latestDecidedDate: async () => null });
      await runCorrection(env.ctx, "2026-12-01", [FLOW, POINT]);
      env.ctx.adapters.store = store;
      env.use(scheduled("small-0.2", { [POINT]: "quarter_start", [FLOW]: "quarter_start" }));
    };
    const decide = async () => {
      env.ctx.adapters.ledger = ledgerWith(ledger, { activeDeclarations: down });
      await expect(runSnapshot(env.ctx, "2026-12-02")).rejects.toThrow("ledger down");
      env.ctx.adapters.ledger = ledger;
    };
    return { env, correct, decide };
  }

  it("is refused before it takes a log entry; removed from the store, it is decided again", async () => {
    const { env, correct, decide } = await heldAndCorrected();
    await decide();
    await correct();
    const error = await failure(runSnapshot(env.ctx, "2026-12-02"));
    expect(error).toMatchObject({ name: "PublisherError", code: "refused" });
    expect(error.message).toContain("at a release that was corrected since");
    remove(env.store, "2026-12-02", 1);
    await runSnapshot(env.ctx, "2026-12-02");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is refused when only the value date was corrected", async () => {
    const { env, correct, decide } = await heldAndCorrected();
    await decide();
    await correct();
    // A correction in the second of the release it replaced, to the same value.
    const state = env.store.export();
    const at = (date: string, revision: number) =>
      state.snapshots.find((s) => s.key.date === date && s.key.revision === revision)?.decide
        ?.items ?? [];
    for (const i of at("2026-12-01", 2)) {
      const held = at("2026-12-02", 1).find((h) => h.metric === i.metric);
      if (!held) throw new Error("expected a held item");
      i.value = held.value;
      i.release = { ...held.release, value_as_of: "2026-11-30T00:00:00Z" };
    }
    env.store.restore(state);
    expect(await failure(runSnapshot(env.ctx, "2026-12-02"))).toMatchObject({ code: "refused" });
  });

  it("goes on when it holds the correction, whose time is before the item it replaced", async () => {
    const { env, correct, decide } = await heldAndCorrected();
    env.at("2026-12-02T03:00:00Z");
    await correct();
    // Version 0.14 released a correction earlier than an item a fast clock had dated.
    const state = env.store.export();
    for (const s of state.snapshots)
      if (s.key.revision === 1)
        for (const i of s.decide?.items ?? []) i.release.released_at = "2026-12-02T05:31:00Z";
    env.store.restore(state);
    env.at("2026-12-03T00:31:00Z");
    await decide();
    expect((await runSnapshot(env.ctx, "2026-12-02")).status).toBe("published");
  });
});

describe("a flow's correction an earlier version decided too early", () => {
  /** The correction of 2026-12-01, decided in the second its flow was released, not submitted. */
  async function undone(entered: boolean) {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-01");
    env.at("2026-12-02T00:31:01Z");
    const up = env.ctx.adapters.ledger;
    const down = async () => {
      throw new Error("ledger down");
    };
    env.ctx.adapters.ledger = ledgerWith(
      up,
      entered ? { advanceDeclaration: down } : { activeDeclarations: down },
    );
    // The check before the compute step passes a ledger that is down.
    await expect(runCorrection(env.ctx, "2026-12-01", [FLOW])).rejects.toThrow("ledger down");
    env.ctx.adapters.ledger = up;
    const state = env.store.export();
    for (const s of state.snapshots) {
      if (s.key.revision !== 2) continue;
      for (const item of s.decide?.items ?? []) item.release.released_at = "2026-12-02T00:31:00Z";
      // Computed again from the changed decision.
      delete s.commit;
      delete s.log;
    }
    env.store.restore(state);
    env.at("2026-12-02T06:00:00Z");
    return env;
  }

  it("is refused before it takes a log entry; removed from the store, it is decided again", async () => {
    const env = await undone(false);
    const error = await failure(runCorrection(env.ctx, "2026-12-01", [FLOW], { revision: 2 }));
    expect(error).toBeInstanceOf(PublisherError);
    expect(error).not.toBeInstanceOf(CorrectionTooEarlyError);
    expect(errorContext(error)).toEqual({ code: "correction_refused", step: "log" });
    expect(error.message).toContain("remove snapshot 2026-12-01 r2 from the store");
    expect(await env.store.loadLog("small")).toHaveLength(1);
    // The days go on meanwhile.
    env.at("2026-12-03T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02");
    remove(env.store, "2026-12-01", 2);
    await runCorrection(env.ctx, "2026-12-01", [FLOW], { revision: 2 });
    expect(problemsOf(env)).toEqual([]);
  });

  it("is finished when it has its log entry, since every later snapshot waits for it", async () => {
    const env = await undone(true);
    const done = await runCorrection(env.ctx, "2026-12-01", [FLOW], { revision: 2 });
    expect(done.status).toBe("published");
  });
});
