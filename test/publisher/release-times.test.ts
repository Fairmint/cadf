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
  type Schedule,
} from "../../src/publisher/index.js";
import { releaseErrors } from "../../src/validate/checks.js";
import { type SeriesSnapshot, seriesProblems } from "../../src/validate/index.js";
import { ledgerWith } from "../helpers/delegate.js";
import { smallFeed, smallMethodology } from "../helpers/small-feed.js";

const POINT = "example.com/parts";
const FLOW = "example.com/moves";

/** Released whenever the feed publishes. */
const ALWAYS = null;
const QUARTERLY: Schedule = { every: "P3M", from: "2026-01-01T00:00:00Z" };

/** The small feed's methodology, each series under the given rule or left out. */
function scheduled(name: string, schedules: Record<string, Schedule | null>): Methodology {
  const m = smallMethodology();
  return {
    ...m,
    name,
    metrics: m.metrics.flatMap((x) => {
      const schedule = schedules[x.key];
      return schedule === undefined ? [] : [{ ...x, rule: schedule ? { schedule } : {} }];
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
      items.push(...releaseErrors(item).map((e) => `${item.item_id}: ${e}`));
    const snapshot = { revision: String(key.revision), items: sign.items };
    archives.set(key.as_of, [...(archives.get(key.as_of) ?? []), snapshot]);
  }
  const { errors } = seriesProblems({
    archives,
    asOfs: [...archives.keys()],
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
async function refused(env: Env, asOf: string, ctx: PublisherContext = env.ctx): Promise<string> {
  const error = await failure(runSnapshot(ctx, asOf));
  expect(error).toBeInstanceOf(ReleaseTooEarlyError);
  expect(error).not.toBeInstanceOf(PublisherError);
  expect(errorContext(error)).toEqual({ code: "release_too_early", step: "decide" });
  const state = await env.store.loadSnapshot({ feed_id: "small", as_of: asOf, revision: 1 });
  expect(state?.compute).toBeDefined();
  expect(state?.decide).toBeUndefined();
  return error.message;
}

/** Takes a snapshot out of the store, as an operator does by hand. */
function remove(store: MemoryStore, asOf: string, revision: number): void {
  const state = store.export();
  state.snapshots = state.snapshots.filter(
    (s) => s.key.as_of !== asOf || s.key.revision !== revision,
  );
  store.restore(state);
}

describe("a snapshot while the clock is behind", () => {
  it("waits until the instant its data goes up to", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2026-12-01T23:59:59Z");
    const error = await failure(runSnapshot(env.ctx, "2026-12-02T00:00:00Z"));
    expect(error).toBeInstanceOf(ReleaseTooEarlyError);
    expect(errorContext(error)).toEqual({ code: "release_too_early", step: "compute" });
    env.at("2026-12-02T00:31:00Z", "2026-12-02T00:00:00Z");
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    expect(problemsOf(env)).toEqual([]);
  });

  it("goes on after a release stated later, of points and of flows", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2026-12-03T05:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    env.at("2026-12-03T00:31:00Z");
    expect((await runSnapshot(env.ctx, "2026-12-03T00:00:00Z")).status).toBe("published");
    // Only the items the fast clock released are refused.
    const problems = problemsOf(env);
    expect(problems).toHaveLength(2);
    for (const p of problems) expect(p).toContain(":2026-12-02T00:00:00Z: released_at");
  });
});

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
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    env.at("2026-12-03T00:31:00Z");
    const load = vi.spyOn(env.store, "loadSnapshot");
    const log = vi.spyOn(env.store, "loadLog");
    await runSnapshot(env.ctx, "2026-12-03T00:00:00Z");
    return [load.mock.calls.length, log.mock.calls.length];
  };
  expect(await reads(20)).toEqual(await reads(1));
});

describe("a release while the clock is a little ahead of the ledger's", () => {
  it("states the ledger's time, so it is not after its record time", async () => {
    const env = await setup(smallMethodology(), true);
    env.at("2026-12-02T00:31:00Z", "2026-12-02T00:31:02Z");
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    env.at("2026-12-02T09:00:00Z", "2026-12-02T09:00:01Z");
    await runCorrection(env.ctx, "2026-12-02T00:00:00Z", [FLOW, POINT]);
    // Behind the ledger's, its own time is right.
    env.at("2026-12-03T00:31:05Z", "2026-12-03T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-03T00:00:00Z");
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
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    env.at("2026-12-02T00:31:00Z", "2026-12-02T00:31:01Z");
    const error = await failure(runCorrection(env.ctx, "2026-12-02T00:00:00Z", [FLOW]));
    expect(error).toBeInstanceOf(CorrectionTooEarlyError);
    expect(
      await env.store.loadSnapshot({
        feed_id: "small",
        as_of: "2026-12-02T00:00:00Z",
        revision: 2,
      }),
    ).toBe(null);
    env.at("2026-12-02T00:31:01Z");
    await runCorrection(env.ctx, "2026-12-02T00:00:00Z", [FLOW]);
    expect(problemsOf(env)).toEqual([]);
  });
});

describe("a correction of a flow whose release time is far ahead", () => {
  it("is refused, not kept waiting, so the snapshot's other series can be corrected", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", "2036-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    env.at("2026-12-02T00:41:00Z");
    const error = await failure(runCorrection(env.ctx, "2026-12-02T00:00:00Z", [POINT, FLOW]));
    expect(error).toBeInstanceOf(PublisherError);
    expect(errorContext(error).code).toBe("correction_refused");
    expect(error.message).toContain(
      `${POINT}:registry-scoped/example%3Asmall:all:2026-12-02T00:00:00Z says it was released at 2036-12-02T00:31:00Z`,
    );
    const r2 = { feed_id: "small", as_of: "2026-12-02T00:00:00Z", revision: 2 };
    expect(await env.store.loadSnapshot(r2)).toBeNull();
  });

  it("waits when that time was right and only the clock is far behind now", async () => {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    env.at("2026-12-02T06:00:00Z", "1970-01-01T00:00:00Z");
    expect(await failure(runCorrection(env.ctx, "2026-12-02T00:00:00Z", [FLOW]))).toBeInstanceOf(
      CorrectionTooEarlyError,
    );
  });
});

describe("a held item whose release time has not come", () => {
  it("is left out when that time is far ahead, and the feed goes on until its next release", async () => {
    const both = { [POINT]: ALWAYS, [FLOW]: QUARTERLY };
    const env = await setup(scheduled("small-0.1", both));
    env.at("2027-01-01T00:31:00Z", "2036-01-01T00:31:00Z");
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.at("2027-01-02T00:31:00Z");
    const next = await runSnapshot(env.ctx, "2027-01-02T00:00:00Z");
    expect(next.state.sign?.items.map((i) => i.metric)).toEqual([POINT]);
    const left = next.warnings?.find((w) => w.code === "release_time_ahead");
    expect(left?.message).toContain(`leaves out ${FLOW}:`);
    // Its next release says when it was released, and covers the days between.
    env.at("2027-04-01T00:31:00Z");
    const { state } = await runSnapshot(env.ctx, "2027-04-01T00:00:00Z");
    expect(state.sign?.items.find((i) => i.metric === FLOW)).toMatchObject({
      period_start: "2027-01-01T00:00:00Z",
      period_end: "2027-04-01T00:00:00Z",
    });
    expect(problemsOf(env).filter((p) => !p.includes(":2027-01-01T00:00:00Z: "))).toEqual([]);
  });

  it("is judged by the ledger's clock when it tells the time", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: QUARTERLY }), true);
    env.at("2027-01-03T00:31:00Z");
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    // Only the local clock is behind: the item is recorded after the time it states.
    env.at("2027-01-03T00:32:00Z", "2027-01-03T00:00:00Z");
    expect((await runSnapshot(env.ctx, "2027-01-02T00:00:00Z")).status).toBe("published");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is judged by the local clock when the ledger's answer is no time", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: QUARTERLY }));
    env.at("2027-01-01T00:31:00Z", "2027-01-02T01:31:00Z");
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.at("2027-01-02T00:31:00Z");
    const now = async () => new Date(Number.NaN);
    env.ctx.adapters.ledger = ledgerWith(env.ledger, { now });
    expect(await refused(env, "2027-01-02T00:00:00Z")).toContain(
      "released at 2027-01-02T01:31:00Z",
    );
  });

  it("is refused a second before that time by the ledger's clock", async () => {
    const env = await setup(scheduled("small-0.1", { [POINT]: QUARTERLY }), true);
    // The first day is released while the ledger cannot tell the time.
    const telling = env.ctx.adapters.ledger;
    env.ctx.adapters.ledger = env.ledger;
    env.at("2027-01-02T00:31:00Z", "2027-01-02T00:31:01Z");
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.ctx.adapters.ledger = telling;
    expect(await refused(env, "2027-01-02T00:00:00Z")).toContain(
      "released at 2027-01-02T00:31:01Z",
    );
    env.at("2027-01-02T00:31:01Z");
    await runSnapshot(env.ctx, "2027-01-02T00:00:00Z");
    expect(problemsOf(env).filter((p) => !p.includes(":2027-01-01T00:00:00Z: "))).toEqual([]);
  });

  it("asks the ledger for the time once, however many items are held", async () => {
    const held = { [POINT]: QUARTERLY, [FLOW]: QUARTERLY };
    const env = await setup(scheduled("small-0.1", held));
    env.at("2027-01-01T00:31:00Z");
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    let asked = 0;
    env.at("2027-01-02T00:31:00Z");
    env.ctx.adapters.ledger = ledgerWith(env.ctx.adapters.ledger, {
      now: async () => {
        asked++;
        return env.clock.now();
      },
    });
    await runSnapshot(env.ctx, "2027-01-02T00:00:00Z");
    // For the local clock before the sources are asked and before the decision, and once for the held items.
    expect(asked).toBe(3);
  });
});

describe("a snapshot decided while the clock ran ahead, and not anchored", () => {
  /** Decides 2026-12-02T00:00:00Z at the local time `local`; the ledger is down at `call`. */
  async function decided(local: string, call: "activeDeclarations" | "createDeclaration") {
    const env = await setup();
    env.at("2026-12-02T00:31:00Z", local);
    const up = env.ctx.adapters.ledger;
    env.ctx.adapters.ledger = ledgerWith(up, {
      [call]: async () => {
        throw new Error("ledger down");
      },
    });
    await expect(runSnapshot(env.ctx, "2026-12-02T00:00:00Z")).rejects.toThrow("ledger down");
    env.ctx.adapters.ledger = up;
    env.at("2026-12-02T00:41:00Z");
    return env;
  }

  it.each([
    ["no log entry", "activeDeclarations", "log"],
    ["its log entry", "createDeclaration", "anchor"],
  ] as const)("is anchored once its time has come (%s)", async (_how, call, step) => {
    const env = await decided("2026-12-02T01:31:00Z", call);
    const error = await failure(runSnapshot(env.ctx, "2026-12-02T00:00:00Z"));
    expect(error).toBeInstanceOf(ReleaseTooEarlyError);
    expect(errorContext(error)).toEqual({ code: "release_too_early", step });
    expect(env.ledger.declarations).toEqual([]);
    env.at("2026-12-02T01:31:00Z");
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is not anchored a second before its time by the ledger's clock", async () => {
    const env = await decided("2026-12-02T00:41:01Z", "createDeclaration");
    const now = async () => new Date("2026-12-02T00:41:00Z");
    env.ctx.adapters.ledger = ledgerWith(env.ledger, { now });
    expect(await failure(runSnapshot(env.ctx, "2026-12-02T00:00:00Z"))).toBeInstanceOf(
      ReleaseTooEarlyError,
    );
    expect(env.ledger.declarations).toEqual([]);
    env.ctx.adapters.ledger = env.ledger;
    env.at("2026-12-02T00:41:01Z");
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    expect(problemsOf(env)).toEqual([]);
  });

  it("is judged by the local clock when the ledger's answer is no time", async () => {
    const env = await decided("2026-12-02T01:31:00Z", "createDeclaration");
    const now = async () => new Date(Number.NaN);
    env.ctx.adapters.ledger = ledgerWith(env.ledger, { now });
    expect(await failure(runSnapshot(env.ctx, "2026-12-02T00:00:00Z"))).toBeInstanceOf(
      ReleaseTooEarlyError,
    );
    expect(env.ledger.declarations).toEqual([]);
  });

  it("is never anchored early without a log entry; removed from the store, it is decided again", async () => {
    const env = await decided("2036-12-02T00:31:00Z", "activeDeclarations");
    await expect(runSnapshot(env.ctx, "2026-12-02T00:00:00Z")).rejects.toThrow(
      "remove snapshot 2026-12-02T00:00:00Z r1 from the store",
    );
    remove(env.store, "2026-12-02T00:00:00Z", 1);
    await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    expect(problemsOf(env)).toEqual([]);
  });

  it("goes on with a log entry when its time is more than a day off, and reports it", async () => {
    const env = await decided("2036-12-02T00:31:00Z", "createDeclaration");
    const { warnings } = await runSnapshot(env.ctx, "2026-12-02T00:00:00Z");
    expect(warnings?.map((w) => w.code)).toEqual(["released_after_record"]);
  });
});
