/**
 * Flows in the publisher (SPEC.md 4.4 and 8): each release covers `[P, E)`,
 * from the end of the last released period (or `series_start`) to the end of
 * the value date; a hold repeats the last release's value, period,
 * `value_as_of` and `released_at`; a correction recomputes its item's period.
 */
import { describe, expect, it } from "vitest";
import { sha256Hex, utf8 } from "../../src/core/index.js";
import { ed25519SeedSigner } from "../../src/core/signing.js";
import type { CadfItem, HashedItem } from "../../src/core/types.js";
import {
  type Contribution,
  CorrectionTooEarlyError,
  checkMethodology,
  checkSources,
  type DayAmount,
  dailySumSource,
  errorContext,
  fixtureSource,
  LogEntryHeldError,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type MetricSource,
  type PublisherContext,
  PublisherError,
  parseMethodology,
  previewNextReleases,
  runCorrection,
  runSnapshot,
} from "../../src/publisher/index.js";
import { decideMetric, flowPeriod, periodValueAsOf } from "../../src/rules/index.js";
import {
  flowSeriesProblems,
  type SeriesSnapshot,
  validateDocument,
} from "../../src/validate/index.js";
import { ledgerWith } from "../helpers/delegate.js";
import { exampleMethodology } from "../helpers/feed.js";

const FLOW = "example.com/widgets_shipped";
const POINT = "example.com/widgets_count";
const FEED = "widgets";

type Rule = Methodology["metrics"][number]["rule"];

const OFF: Rule = {
  schedule: "daily",
  lag_days: "0",
  round_down: null,
  never_decrease: false,
  large_change_holdout: null,
  max_share: null,
  min_contributors: null,
  freeze: false,
};

/** A methodology with one point and one flow, both daily unless `rule` says otherwise. */
function widgets(
  rule: Partial<Rule> = {},
  opts: { name?: string; seriesStart?: string } = {},
): Record<string, unknown> {
  return {
    cadf_methodology: "0.2",
    name: opts.name ?? "widgets-0.1",
    feed_id: FEED,
    spec_version: "0.3",
    description: "Widgets in stock and widgets shipped.",
    asset: { id_scheme: "registry-scoped", id: "example:widgets", asset_class: "equity" },
    freeze_tags: [],
    metrics: [
      {
        key: POINT,
        kind: "point",
        unit: "count",
        profile: "equity/0.1",
        source_key: "stock",
        source_params: {},
        description: "Widgets in stock at the cutoff.",
        dimensions: {},
        trust: "declared",
        aggregation: "publisher",
        tags: [],
        rule: OFF,
      },
      {
        key: FLOW,
        kind: "flow",
        unit: "count",
        profile: "equity/0.1",
        source_key: "shipments",
        source_params: {},
        description: "Widgets shipped in the item's period.",
        dimensions: {},
        trust: "declared",
        aggregation: "publisher",
        tags: [],
        series_start: opts.seriesStart ?? "2027-03-01",
        rule: { ...OFF, ...rule },
      },
    ],
  };
}

function methodologyOf(
  rule: Partial<Rule> = {},
  opts: { name?: string; seriesStart?: string } = {},
) {
  return parseMethodology(JSON.stringify(widgets(rule, opts)));
}

interface Env {
  ctx: PublisherContext;
  store: MemoryStore;
  clock: ManualClock;
  /** Each day's amount; 10 when absent. */
  amounts: Map<string, DayAmount>;
  /** The periods the flow source was asked for, as `<start>/<end>`. */
  requests: string[];
}

function makeEnv(methodology: Methodology, feedStart = "2027-03-01"): Env {
  const clock = new ManualClock(`${feedStart}T00:31:00Z`);
  const store = new MemoryStore();
  const amounts = new Map<string, DayAmount>();
  const requests: string[] = [];
  const daily = dailySumSource((_k, date) => amounts.get(date) ?? "10");
  const shipments: MetricSource = {
    kinds: ["flow"],
    async compute(request) {
      if (request.kind === "flow") {
        requests.push(`${request.period.start.toISOString()}/${request.period.end.toISOString()}`);
      }
      return daily.compute(request);
    },
  };
  let salt = 0;
  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 0,
      methodologyUrl: (name) => `https://feed.example.test/methodology/${name}`,
      feedStart,
    },
    adapters: {
      sources: { stock: fixtureSource(() => "500"), shipments },
      store,
      ledger: new MemoryLedger(clock),
      signer: ed25519SeedSigner("test-key-1", new Uint8Array(32).fill(7)),
      archive: new MemoryArchive(),
      clock,
      salt: () => sha256Hex(utf8(`salt-${salt++}`)),
    },
  };
  return { ctx, store, clock, amounts, requests };
}

/** The flow's published items, oldest snapshot and revision first. */
function flowItems(env: Env): CadfItem[] {
  return env.store
    .list(FEED)
    .flatMap((s) => s.sign?.items ?? [])
    .filter((i) => i.metric === FLOW);
}

function periodOf(item: CadfItem | undefined): string {
  return `${item?.period_start?.slice(0, 10)}/${item?.period_end?.slice(0, 10)}`;
}

/** Runs one day at a time, the clock one release time after each day. */
async function runDays(env: Env, from: string, through: string): Promise<void> {
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${through}T00:00:00Z`); ) {
    const date = d.toISOString().slice(0, 10);
    d = new Date(d.getTime() + 86_400_000);
    env.clock.set(`${d.toISOString().slice(0, 10)}T00:31:00Z`);
    await runSnapshot(env.ctx, date);
  }
}

describe("flow periods (flowPeriod)", () => {
  const daily = { lag_days: "0" };

  it("starts at series_start, then where the last release ended, and ends at the value date's end", () => {
    expect(flowPeriod(daily, "2027-03-01", "2027-03-01", null)).toEqual({
      start: "2027-03-01T00:00:00Z",
      end: "2027-03-02T00:00:00Z",
    });
    // A feed that starts after series_start: the first period covers the time since.
    expect(flowPeriod(daily, "2027-03-01", "2027-03-04", null)).toEqual({
      start: "2027-03-01T00:00:00Z",
      end: "2027-03-05T00:00:00Z",
    });
    expect(
      flowPeriod({ lag_days: "2" }, "2027-03-01", "2027-03-10", {
        period_end: "2027-03-07T00:00:00Z",
      }),
    ).toEqual({ start: "2027-03-07T00:00:00Z", end: "2027-03-09T00:00:00Z" });
  });

  it("is null when the value date's end is not after P: before series_start, or after a raised lag", () => {
    expect(flowPeriod(daily, "2027-03-05", "2027-03-04", null)).toBeNull();
    expect(flowPeriod({ lag_days: "1" }, "2027-03-05", "2027-03-05", null)).toBeNull();
    const previous = { period_end: "2027-03-10T00:00:00Z" };
    expect(flowPeriod({ lag_days: "1" }, "2027-03-01", "2027-03-10", previous)).toBeNull();
    expect(flowPeriod({ lag_days: "3" }, "2027-03-01", "2027-03-11", previous)).toBeNull();
  });

  it("refuses a previous release with no period, or one off the day grid", () => {
    expect(() => flowPeriod(daily, "2027-03-01", "2027-03-04", {})).toThrow(/no period_end/);
    expect(() =>
      flowPeriod(daily, "2027-03-01", "2027-03-04", { period_end: "2027-03-02T06:00:00Z" }),
    ).toThrow(/not a period boundary/);
  });

  it("value_as_of is the last day the period covers", () => {
    expect(periodValueAsOf({ start: "2027-01-01T00:00:00Z", end: "2027-04-01T00:00:00Z" })).toBe(
      "2027-03-31",
    );
  });
});

describe("dailySumSource", () => {
  const request = (start: string, end: string) => ({
    kind: "flow" as const,
    metric_key: FLOW,
    period: { start: new Date(`${start}T00:00:00Z`), end: new Date(`${end}T00:00:00Z`) },
    params: {},
  });

  it("telescopes: adjacent periods add up to their union, contributor by contributor", async () => {
    const parts = (date: string): DayAmount => {
      const n = Number(date.slice(8, 10));
      const contributions: Contribution[] = [
        { contributor_id: "a", value: String(n), disclosure: null },
        { contributor_id: "b", value: String(2 * n), disclosure: null },
      ];
      return { value: String(3 * n), contributions };
    };
    const source = dailySumSource((_k, date) => parts(date));
    const one = await source.compute(request("2027-03-01", "2027-03-03"));
    const two = await source.compute(request("2027-03-03", "2027-03-06"));
    const union = await source.compute(request("2027-03-01", "2027-03-06"));
    expect(BigInt(one.value) + BigInt(two.value)).toBe(BigInt(union.value));
    expect(union.value).toBe(String(3 * (1 + 2 + 3 + 4 + 5)));
    expect(union.contributions).toEqual([
      { contributor_id: "a", value: "15", disclosure: null },
      { contributor_id: "b", value: "30", disclosure: null },
    ]);
    expect(union).toMatchObject({
      cutoff: "2027-03-06T00:00:00Z",
      period_start: "2027-03-01T00:00:00Z",
    });
    expect(union.input_hashes.map((h) => h.input)).toEqual([
      `${FLOW}@2027-03-01T00:00:00Z/2027-03-06T00:00:00Z`,
    ]);
  });

  it("refuses a point request, a missing day and a period off the day grid", async () => {
    const source = dailySumSource((_k, date) => (date === "2027-03-02" ? undefined : "1"));
    expect(source.kinds).toEqual(["flow"]);
    await expect(
      source.compute({ kind: "point", metric_key: FLOW, cutoff: new Date(), params: {} }),
    ).rejects.toThrow(
      "daily sum: example.com/widgets_shipped is a point, which it does not compute",
    );
    await expect(source.compute(request("2027-03-01", "2027-03-03"))).rejects.toThrow(
      "no amount for example.com/widgets_shipped on 2027-03-02",
    );
    await expect(
      source.compute({
        ...request("2027-03-03", "2027-03-04"),
        period: {
          start: new Date("2027-03-03T00:00:00Z"),
          end: new Date("2027-03-04T12:00:00Z"),
        },
      }),
    ).rejects.toThrow(/not a UTC midnight/);
  });

  it("the point fixture refuses a flow request", async () => {
    await expect(
      fixtureSource(() => "1").compute(request("2027-03-01", "2027-03-02")),
    ).rejects.toThrow("fixture: example.com/widgets_shipped is a flow, which it does not compute");
  });
});

describe("publishing a flow", () => {
  it("releases one daily period per snapshot, contiguous from series_start", async () => {
    const env = makeEnv(methodologyOf());
    env.amounts.set("2027-03-02", "7");
    await runDays(env, "2027-03-01", "2027-03-03");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-02/2027-03-03",
      "2027-03-03/2027-03-04",
    ]);
    expect(items.map((i) => i.value)).toEqual(["10", "7", "10"]);
    expect(items.map((i) => i.release.value_as_of)).toEqual([
      "2027-03-01",
      "2027-03-02",
      "2027-03-03",
    ]);
    for (const item of items) expect(validateDocument("servedItem", item)).toEqual([]);
    // The point beside it carries no period.
    const point = env.store
      .list(FEED)
      .flatMap((s) => s.sign?.items ?? [])
      .find((i) => i.metric === POINT);
    expect(point?.period_start).toBeUndefined();
    expect(point?.period_end).toBeUndefined();
    // The stored true value keeps the period: cutoff is its end.
    const computed = env.store.list(FEED)[1]?.compute?.values.find((v) => v.metric_key === FLOW);
    expect(computed).toMatchObject({
      period_start: "2027-03-02T00:00:00Z",
      cutoff: "2027-03-03T00:00:00Z",
      value: "7",
    });
  });

  it("starts the first release at series_start when the feed starts later", async () => {
    const env = makeEnv(methodologyOf(), "2027-03-05");
    await runDays(env, "2027-03-05", "2027-03-06");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual(["2027-03-01/2027-03-06", "2027-03-06/2027-03-07"]);
    expect(items[0]?.value).toBe("50");
  });

  it("publishes nothing while the value date is before series_start", async () => {
    const env = makeEnv(methodologyOf({}, { seriesStart: "2027-03-03" }));
    await runDays(env, "2027-03-01", "2027-03-03");
    expect(flowItems(env).map(periodOf)).toEqual(["2027-03-03/2027-03-04"]);
    const first = env.store.list(FEED)[0]?.decide?.decisions.find((d) => d.metric_key === FLOW);
    expect(first?.outcomes).toEqual(["no_value", "absent"]);
  });

  it("with lag_days 2, each release covers the day two days before the snapshot", async () => {
    const env = makeEnv(methodologyOf({ lag_days: "2" }));
    await runDays(env, "2027-03-01", "2027-03-04");
    const items = flowItems(env);
    expect(items.map((i) => i.as_of.slice(0, 10))).toEqual(["2027-03-03", "2027-03-04"]);
    expect(items.map(periodOf)).toEqual(["2027-03-01/2027-03-02", "2027-03-02/2027-03-03"]);
    expect(items[0]?.privacy.suppression).toBe("daily; lag_days-2");
  });

  it("under quarter_start, holds between quarter ends and then releases the whole quarter", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: "quarter_start" }, { seriesStart: "2027-01-01" }),
    );
    await runDays(env, "2027-03-30", "2027-04-01");
    const items = flowItems(env);
    // Nothing before the first release day; the release covers the quarter; the next day holds it.
    expect(items.map((i) => i.as_of.slice(0, 10))).toEqual(["2027-03-31", "2027-04-01"]);
    expect(items.map(periodOf)).toEqual(["2027-01-01/2027-04-01", "2027-01-01/2027-04-01"]);
    expect(items[0]?.value).toBe(String(10 * 90));
    expect(items[1]?.value).toBe(items[0]?.value);
    expect(items[1]?.release).toEqual({
      ...items[0]?.release,
      next_release_not_before: "2027-07-01",
    });
    // The source is asked only on the release day.
    expect(env.requests).toEqual(["2027-01-01T00:00:00.000Z/2027-04-01T00:00:00.000Z"]);
  });

  it("holds a period min_contributors gates, then releases from the end of the last release", async () => {
    const env = makeEnv(methodologyOf({ min_contributors: "2" }));
    const parts = (...ids: string[]): DayAmount => ({
      value: String(5 * ids.length),
      contributions: ids.map((id) => ({ contributor_id: id, value: "5", disclosure: null })),
    });
    env.amounts.set("2027-03-01", parts("a", "b"));
    env.amounts.set("2027-03-02", parts("a"));
    env.amounts.set("2027-03-03", parts("a"));
    env.amounts.set("2027-03-04", parts("b"));
    await runDays(env, "2027-03-01", "2027-03-04");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      // Held twice: only one contributor shipped in [03-02, 03-03), and in [03-02, 03-04).
      "2027-03-01/2027-03-02",
      "2027-03-01/2027-03-02",
      // Released over the whole time since: a and b both shipped in [03-02, 03-05).
      "2027-03-02/2027-03-05",
    ]);
    expect(items.map((i) => i.value)).toEqual(["10", "10", "10", "15"]);
    expect(items[1]?.release.released_at).toBe(items[0]?.release.released_at);
    expect(items[2]?.release.value_as_of).toBe("2027-03-01");
    const held = env.store.list(FEED)[1]?.decide?.decisions.find((d) => d.metric_key === FLOW);
    expect(held?.outcomes).toEqual(["min_contributors_not_met"]);
    expect(env.requests.slice(1)).toEqual([
      "2027-03-02T00:00:00.000Z/2027-03-03T00:00:00.000Z",
      "2027-03-02T00:00:00.000Z/2027-03-04T00:00:00.000Z",
      "2027-03-02T00:00:00.000Z/2027-03-05T00:00:00.000Z",
    ]);
  });

  it("refuses round_down on a flow: rounded periods would not add up", () => {
    expect(() => methodologyOf({ round_down: "4" })).toThrow(
      `${FLOW}: round_down is defined on points and must be off on a flow`,
    );
  });

  it("holds while frozen, and the release after unfreezing spans the frozen days", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-01", "2027-03-01");
    env.ctx.methodology = methodologyOf({ freeze: true }, { name: "widgets-0.1-frozen" });
    await runDays(env, "2027-03-02", "2027-03-03");
    env.ctx.methodology = methodologyOf({}, { name: "widgets-0.2" });
    await runDays(env, "2027-03-04", "2027-03-04");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-01/2027-03-02",
      "2027-03-01/2027-03-02",
      "2027-03-02/2027-03-05",
    ]);
    expect(items[3]?.value).toBe("30");
    expect(items[1]?.privacy.suppression).toBe("daily; freeze");
    expect(items[1]?.release.next_release_not_before).toBeNull();
    // A frozen flow's source is not called.
    expect(env.requests).toHaveLength(2);
  });

  it("holds, never emitting an empty period, when a new methodology raises lag_days", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-01", "2027-03-02");
    env.ctx.methodology = methodologyOf({ lag_days: "2" }, { name: "widgets-0.2" });
    await runDays(env, "2027-03-03", "2027-03-05");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-02/2027-03-03",
      // 03-03 and 03-04 under lag 2 end at 03-02 and 03-03: nothing after P, so held.
      "2027-03-02/2027-03-03",
      "2027-03-02/2027-03-03",
      "2027-03-03/2027-03-04",
    ]);
    const held = env.store.list(FEED)[2]?.decide?.decisions.find((d) => d.metric_key === FLOW);
    expect(held?.outcomes).toEqual(["no_new_period"]);
    expect(items[2]?.release.value_as_of).toBe("2027-03-02");
  });

  it("a correction recomputes its item's period, and later holds repeat the corrected value", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: "quarter_start" }, { seriesStart: "2027-01-01" }),
    );
    await runDays(env, "2027-03-31", "2027-04-01");
    // Two days of the quarter were counted short; the correction recomputes the same period.
    env.amounts.set("2027-02-10", "110");
    env.clock.set("2027-04-02T09:00:00Z");
    const corrected = await runCorrection(env.ctx, "2027-03-31", [FLOW]);
    const fixed = corrected.state.sign?.items[0];
    expect(periodOf(fixed)).toBe("2027-01-01/2027-04-01");
    expect(fixed?.value).toBe(String(10 * 90 + 100));
    expect(fixed?.replaces).toBe(`${FEED}:${FLOW}:all:2027-03-31`);
    expect(fixed?.release.released_at).toBe("2027-04-02T09:00:00Z");
    expect(env.requests.at(-1)).toBe("2027-01-01T00:00:00.000Z/2027-04-01T00:00:00.000Z");
    await runDays(env, "2027-04-02", "2027-04-02");
    const items = flowItems(env);
    // The hold published before the correction keeps the earlier value; the one after repeats it.
    expect(items.map((i) => [i.item_id.split(":all:")[1], i.value])).toEqual([
      ["2027-03-31", "900"],
      ["2027-03-31:r2", "1000"],
      ["2027-04-01", "900"],
      ["2027-04-02", "1000"],
    ]);
    expect(items[3]?.release.released_at).toBe("2027-04-02T09:00:00Z");
    expect(periodOf(items[3])).toBe("2027-01-01/2027-04-01");
  });

  /** One released flow item, and the time it was released at. */
  async function released() {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-01", "2027-03-01");
    return { env, at: "2027-03-02T00:31:00Z", key: { feed_id: FEED, date: "2027-03-01" } };
  }

  it.each([
    ["in the same second", "2027-03-02T00:31:00.900Z"],
    ["by a clock that is behind", "2027-03-02T00:21:00Z"],
  ])("a flow is not corrected %s as its release, and nothing is opened", async (_how, now) => {
    const { env, at, key } = await released();
    env.clock.set(now);
    const error = await runCorrection(env.ctx, key.date, [FLOW]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CorrectionTooEarlyError);
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(errorContext(error).code).toBe("correction_too_early");
    expect(String(error)).toContain(at);
    expect(await env.store.loadSnapshot({ ...key, revision: 2 })).toBeNull();
    // A point has no such rule, and one second later the flow can be corrected.
    env.clock.set("2027-03-02T00:31:01Z");
    await runCorrection(env.ctx, key.date, [FLOW]);
    expect(flowItems(env).at(-1)?.release.released_at).toBe("2027-03-02T00:31:01Z");
  });

  it("a correction waits for a later day that is decided and not anchored", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: "quarter_start" }, { seriesStart: "2027-01-01" }),
      "2027-03-31",
    );
    await runDays(env, "2027-03-31", "2027-03-31");
    // The next day holds the flow. It is decided, and the process stops there.
    env.clock.set("2027-04-02T00:31:00Z");
    const { appendLog } = env.store;
    env.store.appendLog = () => Promise.reject(new Error("stopped"));
    await expect(runSnapshot(env.ctx, "2027-04-01")).rejects.toThrow("stopped");
    env.store.appendLog = appendLog;
    env.amounts.set("2027-03-31", "25");
    // The day repeats the value from before the correction, so it is recorded before it.
    const early = await runCorrection(env.ctx, "2027-03-31", [FLOW]).catch((e: unknown) => e);
    expect(errorContext(early).code).toBe("log_entry_held");
    const corrected = { feed_id: FEED, date: "2027-03-31", revision: 2 };
    expect(await env.store.loadSnapshot(corrected)).toBeNull();
    await runSnapshot(env.ctx, "2027-04-01");
    await runCorrection(env.ctx, "2027-03-31", [FLOW]);
    env.clock.set("2027-04-03T00:31:00Z");
    await runSnapshot(env.ctx, "2027-04-02");
    const log = await env.store.loadLog(FEED);
    expect(log.map((r) => `${r.key.date} r${r.key.revision}`)).toEqual([
      "2027-03-31 r1",
      "2027-04-01 r1",
      "2027-03-31 r2",
      "2027-04-02 r1",
    ]);
    const value = async (date: string, revision: number) =>
      (await env.store.loadSnapshot({ feed_id: FEED, date, revision }))?.sign?.items.find(
        (i) => i.metric === FLOW,
      )?.value;
    expect([await value("2027-04-01", 1), await value("2027-04-02", 1)]).toEqual(["900", "915"]);
  });

  it("a correction waits for every later decided day, also one before a day that is in the log", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: "quarter_start" }, { seriesStart: "2027-01-01" }),
      "2027-03-31",
    );
    await runDays(env, "2027-03-31", "2027-03-31");
    env.clock.set("2027-04-03T00:31:00Z");
    const { appendLog } = env.store;
    env.store.appendLog = () => Promise.reject(new Error("stopped"));
    await expect(runSnapshot(env.ctx, "2027-04-01")).rejects.toThrow("stopped");
    env.store.appendLog = appendLog;
    // An earlier version let the next day enter the log first: hide this one from the check.
    const { loadSnapshot } = env.store;
    env.store.loadSnapshot = async (k) =>
      k.date === "2027-04-01" ? null : loadSnapshot.call(env.store, k);
    await runSnapshot(env.ctx, "2027-04-02");
    env.store.loadSnapshot = loadSnapshot;
    env.amounts.set("2027-03-31", "25");
    await expect(runCorrection(env.ctx, "2027-03-31", [FLOW])).rejects.toThrow(
      "snapshot 2027-04-01 r1 is decided and not published",
    );
    await runSnapshot(env.ctx, "2027-04-01");
    expect((await runCorrection(env.ctx, "2027-03-31", [FLOW])).status).toBe("published");
  });

  it("a day waits for an earlier day that is decided and not in the log", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: "quarter_start" }, { seriesStart: "2027-01-01" }),
      "2027-03-30",
    );
    await runDays(env, "2027-03-30", "2027-03-30");
    // The quarter ends: the day releases the flow, and the ledger is down.
    env.clock.set("2027-04-01T00:31:00Z");
    const { ledger } = env.ctx.adapters;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      activeDeclarations: () => Promise.reject(new Error("ledger unavailable")),
    });
    await expect(runSnapshot(env.ctx, "2027-03-31")).rejects.toThrow("ledger unavailable");
    env.ctx.adapters.ledger = ledger;
    // The next day would hold that release, so it is not recorded before it.
    env.clock.set("2027-04-02T00:31:00Z");
    const early = await runSnapshot(env.ctx, "2027-04-01").catch((e: unknown) => e);
    expect(early).toBeInstanceOf(LogEntryHeldError);
    expect(String(early)).toContain("snapshot 2027-03-31 r1 is decided and not in the feed's log");
    const next = { feed_id: FEED, date: "2027-04-01", revision: 1 };
    expect(await env.store.loadSnapshot(next)).toBeNull();
    await runSnapshot(env.ctx, "2027-03-31");
    await runSnapshot(env.ctx, "2027-04-01");
    const log = await env.store.loadLog(FEED);
    expect(log.map((r) => r.key.date)).toEqual(["2027-03-30", "2027-03-31", "2027-04-01"]);
    expect(flowItems(env).map(periodOf)).toEqual([
      "2027-01-01/2027-04-01",
      "2027-01-01/2027-04-01",
    ]);
  });

  it("a correction does not wait for a later day that was decided with no items", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-01", "2027-03-01");
    // The next methodology has one metric, which has not been released yet.
    const next = widgets({}, { name: "widgets-0.2" }) as { metrics: Record<string, unknown>[] };
    const rule = { ...OFF, schedule: "quarter_start" };
    next.metrics = [{ ...next.metrics[0], key: "example.com/widgets_returned", rule }];
    env.clock.set("2027-03-03T00:31:00Z");
    const ctx = { ...env.ctx, methodology: parseMethodology(JSON.stringify(next)) };
    expect((await runSnapshot(ctx, "2027-03-02")).status).toBe("empty");
    expect((await runCorrection(env.ctx, "2027-03-01", [POINT])).status).toBe("published");
  });

  it("a point is corrected whatever the clock reads", async () => {
    const { env, key } = await released();
    expect((await runCorrection(env.ctx, key.date, [POINT])).status).toBe("published");
  });

  it("a flow's correction is not decided when the clock steps back while it is computed", async () => {
    const { env, key } = await released();
    env.clock.set("2027-03-02T01:00:00Z");
    const shipments = env.ctx.adapters.sources.shipments as MetricSource;
    let asked = 0;
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      shipments: {
        kinds: ["flow"],
        compute: async (request) => {
          asked++;
          env.clock.set("2027-03-02T00:30:00Z");
          return shipments.compute(request);
        },
      },
    };
    await expect(runCorrection(env.ctx, key.date, [FLOW])).rejects.toThrow(CorrectionTooEarlyError);
    const second = { ...key, revision: 2 };
    expect((await env.store.loadSnapshot(second))?.decide).toBeUndefined();
    // Still too early: refused again, and the sources are not asked for nothing.
    await expect(runCorrection(env.ctx, key.date, [FLOW], { revision: 2 })).rejects.toThrow(
      CorrectionTooEarlyError,
    );
    expect(asked).toBe(1);
    env.ctx.adapters.sources = { ...env.ctx.adapters.sources, shipments };
    env.clock.set("2027-03-02T01:00:00Z");
    const done = await runCorrection(env.ctx, key.date, [FLOW], { revision: 2 });
    expect(done.status).toBe("published");
  });

  it("a flow's item is not corrected as a point after the metric changed its kind", async () => {
    const { env, key } = await released();
    env.clock.set("2027-03-02T01:00:00Z");
    const file = widgets({}, { name: "widgets-0.2" });
    const flow = (file.metrics as Record<string, unknown>[])[1];
    if (!flow) throw new Error("expected the flow");
    flow.kind = "point";
    flow.source_key = "stock";
    delete flow.series_start;
    const ctx = { ...env.ctx, methodology: parseMethodology(JSON.stringify(file)) };
    await expect(runCorrection(ctx, key.date, [FLOW])).rejects.toMatchObject({
      code: "methodology_invalid",
    });
    expect((await env.store.loadSnapshot({ ...key, revision: 2 }))?.anchor).toBeUndefined();
  });

  it("a hold decided while a correction is decided but not anchored repeats the anchored revision", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: "quarter_start" }, { seriesStart: "2027-01-01" }),
    );
    await runDays(env, "2027-03-31", "2027-04-01");
    env.amounts.set("2027-02-10", "110");
    env.clock.set("2027-04-02T09:00:00Z");
    // The correction is decided, then the store fails once as it reserves the
    // correction's log entry: nothing holds the log, and nothing is anchored.
    const append = env.store.appendLog.bind(env.store);
    let fail = true;
    env.store.appendLog = async (feedId, from, keys) => {
      if (fail && keys.some((k) => k.revision === 2)) throw new Error("store unavailable");
      return append(feedId, from, keys);
    };
    await expect(runCorrection(env.ctx, "2027-03-31", [FLOW])).rejects.toThrow("store unavailable");
    fail = false;
    // The next day is decided before the correction resumes: its hold repeats revision 1.
    await runDays(env, "2027-04-02", "2027-04-02");
    env.clock.set("2027-04-03T09:00:00Z");
    await runCorrection(env.ctx, "2027-03-31", [FLOW], { revision: 2 });
    await runDays(env, "2027-04-03", "2027-04-03");
    const items = flowItems(env);
    expect(items.map((i) => [i.item_id.split(":all:")[1], i.value])).toEqual([
      ["2027-03-31", "900"],
      ["2027-03-31:r2", "1000"],
      ["2027-04-01", "900"],
      ["2027-04-02", "900"],
      ["2027-04-03", "1000"],
    ]);
    // And the series validates: each hold repeats the latest revision recorded before it.
    const archives = new Map<string, SeriesSnapshot[]>();
    for (const s of env.store.list(FEED)) {
      if (!s.decide || !s.anchor) continue;
      archives.set(s.key.date, [
        ...(archives.get(s.key.date) ?? []),
        {
          revision: String(s.key.revision),
          declaration: { record_time: s.anchor.record_time },
          items: s.decide.items,
        },
      ]);
    }
    // Every snapshot of the feed is read, as its log would list them.
    const found = flowSeriesProblems({
      archives,
      snapshotDates: [...archives.keys()],
      methodology: () => env.ctx.methodology,
    });
    expect({ errors: found.errors, warnings: found.warnings }).toEqual({
      errors: [],
      warnings: [],
    });
  });

  describe("a flow first seen after a methodology without it", () => {
    // The flow is new in widgets-0.1; the feed's earlier snapshots ran widgets-0.0, which has
    // only the point. The read starts after the feed's first snapshot.
    const before = () =>
      parseMethodology(
        JSON.stringify({
          ...widgets({}, { name: "widgets-0.0" }),
          metrics: [(widgets().metrics as unknown[])[0]],
        }),
      );
    async function seriesOf(
      rewrite: (
        date: string,
        item: HashedItem,
        byDate: Map<string, HashedItem[]>,
      ) => HashedItem | null,
      rule: Partial<Rule> = {},
    ) {
      const env = makeEnv(methodologyOf(), "2027-02-27");
      await runDays(env, "2027-02-27", "2027-03-03");
      const byDate = new Map<string, HashedItem[]>();
      for (const s of env.store.list(FEED)) if (s.decide) byDate.set(s.key.date, s.decide.items);
      const archives = new Map<string, SeriesSnapshot[]>();
      for (const s of env.store.list(FEED)) {
        if (!s.decide || !s.anchor) continue;
        const items = s.decide.items
          .map((item) =>
            s.key.date < "2027-03-01"
              ? { ...item, evidence: { ...item.evidence, methodology: "urn:widgets-0.0" } }
              : rewrite(s.key.date, item, byDate),
          )
          .filter((item): item is HashedItem => item !== null);
        archives.set(s.key.date, [
          {
            revision: String(s.key.revision),
            declaration: { record_time: s.anchor.record_time },
            items,
          },
        ]);
      }
      const dates = [...archives.keys()];
      archives.delete("2027-02-27");
      const old = before();
      const current = methodologyOf(rule);
      return flowSeriesProblems({
        archives,
        snapshotDates: dates,
        methodology: (url) => (url === "urn:widgets-0.0" ? old : current),
      });
    }

    it("checks a first release from series_start: S3 and S4 run", async () => {
      // Read under a frozen rule, the release on 2027-03-01 breaks S4.
      const found = await seriesOf((_d, item) => item, { freeze: true });
      expect(found.errors.map((e) => e.message)).toContain(
        `flow ${FLOW} released 2027-03-01T00:00:00Z/2027-03-02T00:00:00Z on 2027-03-01 while frozen`,
      );
    });

    it("does not take a held opening period for a release", async () => {
      // Dropped on 2027-03-01 and listed again on 2027-03-02, still holding the period released
      // before the drop (min_contributors lets a flow hold on a release day).
      const found = await seriesOf(
        (date, item, byDate) => {
          if (date === "2027-03-01")
            return item.metric === FLOW
              ? null
              : { ...item, evidence: { ...item.evidence, methodology: "urn:widgets-0.0" } };
          if (item.metric !== FLOW) return item;
          if (date === "2027-03-02") {
            const opening = byDate.get("2027-03-01")?.find((i) => i.metric === FLOW);
            return opening ? { ...opening, as_of: item.as_of } : item;
          }
          return item;
        },
        { min_contributors: "2" },
      );
      expect(found.errors.filter((e) => /released 2027-03-01T00:00:00Z\//.test(e.message))).toEqual(
        [],
      );
      expect(found.warnings.map((w) => w.message)).toContain(
        `series ${FLOW} not checked between 2027-02-27 and 2027-03-02`,
      );
    });
  });

  it("refuses a methodology that moves a released flow's series_start, earlier or later", async () => {
    for (const seriesStart of ["2027-03-05", "2027-03-02", "2027-02-01"]) {
      const env = makeEnv(methodologyOf());
      await runDays(env, "2027-03-01", "2027-03-02");
      env.ctx.methodology = methodologyOf({}, { name: "widgets-0.2", seriesStart });
      await expect(runDays(env, "2027-03-03", "2027-03-03")).rejects.toThrow(
        `${FLOW}: series_start ${seriesStart} differs from its first released period, which starts 2027-03-01T00:00:00Z; a released flow keeps its series_start`,
      );
    }
  });

  it("refuses to decide a date before one already decided, so periods never overlap", async () => {
    const env = makeEnv(methodologyOf(), "2027-03-03");
    await runDays(env, "2027-03-03", "2027-03-03");
    expect(flowItems(env).map(periodOf)).toEqual(["2027-03-01/2027-03-04"]);
    await expect(runSnapshot(env.ctx, "2027-03-02")).rejects.toThrow(
      "snapshot 2027-03-02: 2027-03-03 is already decided; a date is decided only after every earlier one, and a past date changes only through a correction",
    );
    expect(env.store.list(FEED).some((s) => s.key.date === "2027-03-02")).toBe(false);
  });

  it("computes a flow again when an earlier day was released after its compute step", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-01", "2027-03-01");
    // A day is skipped, and the next one stops between its compute and decide steps, twice.
    env.clock.set("2027-03-04T00:31:00Z");
    const { archive } = env.ctx.adapters;
    env.ctx.adapters.archive = { put: () => Promise.reject(new Error("archive unavailable")) };
    for (let i = 0; i < 2; i++)
      await expect(runSnapshot(env.ctx, "2027-03-03")).rejects.toThrow("archive unavailable");
    env.ctx.adapters.archive = archive;
    // The skipped day releases its part of that period.
    await runSnapshot(env.ctx, "2027-03-02");
    await runSnapshot(env.ctx, "2027-03-03");
    expect(flowItems(env).map((i) => `${periodOf(i)} ${i.value}`)).toEqual([
      "2027-03-01/2027-03-02 10",
      "2027-03-02/2027-03-03 10",
      "2027-03-03/2027-03-04 10",
    ]);
    // A saved value whose period stands is not computed again.
    const midnight = "T00:00:00.000Z";
    expect(env.requests).toEqual([
      `2027-03-01${midnight}/2027-03-02${midnight}`,
      `2027-03-02${midnight}/2027-03-04${midnight}`,
      `2027-03-02${midnight}/2027-03-03${midnight}`,
      `2027-03-03${midnight}/2027-03-04${midnight}`,
    ]);
  });

  it("refuses to correct a held flow item", async () => {
    const env = makeEnv(methodologyOf({ min_contributors: "1" }));
    env.amounts.set("2027-03-01", {
      value: "10",
      contributions: [{ contributor_id: "a", value: "10", disclosure: null }],
    });
    env.amounts.set("2027-03-02", { value: "0", contributions: [] });
    await runDays(env, "2027-03-01", "2027-03-02");
    expect(flowItems(env).map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-01/2027-03-02",
    ]);
    await expect(runCorrection(env.ctx, "2027-03-02", [FLOW])).rejects.toThrow(
      `correction of ${FLOW}: its item on 2027-03-02 repeats an earlier period; only the item that released a period can be corrected`,
    );
  });

  it("skips flows in the preview, and computes none for it", async () => {
    const env = makeEnv(methodologyOf());
    const previews = await previewNextReleases(env.ctx, "2027-03-05");
    expect(previews.map((p) => p.metricKey)).toEqual([POINT]);
    expect(env.requests).toEqual([]);
  });
});

describe("sources a flow refuses", () => {
  const wrong = (env: Env, edit: (v: Awaited<ReturnType<MetricSource["compute"]>>) => object) => {
    const inner = dailySumSource(() => "1");
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      shipments: {
        kinds: ["flow"],
        compute: async (request) => ({
          ...(await inner.compute(request)),
          ...edit(await inner.compute(request)),
        }),
      },
    };
  };

  it("refuses a value that does not echo the requested period", async () => {
    const env = makeEnv(methodologyOf());
    wrong(env, () => ({ period_start: "2027-02-28T00:00:00Z" }));
    await expect(runSnapshot(env.ctx, "2027-03-01")).rejects.toThrow(
      `source shipments for ${FLOW} returned period_start 2027-02-28T00:00:00Z, not 2027-03-01T00:00:00Z`,
    );
    const noStart = makeEnv(methodologyOf());
    wrong(noStart, () => ({ period_start: undefined }));
    await expect(runSnapshot(noStart.ctx, "2027-03-01")).rejects.toThrow(
      /returned period_start undefined/,
    );
    const cutoff = makeEnv(methodologyOf());
    wrong(cutoff, () => ({ cutoff: "2027-03-03T00:00:00Z" }));
    await expect(runSnapshot(cutoff.ctx, "2027-03-01")).rejects.toThrow(
      `source shipments for ${FLOW} returned cutoff 2027-03-03T00:00:00Z, not 2027-03-02T00:00:00Z`,
    );
  });

  it("refuses a point value that carries a period", async () => {
    const env = makeEnv(methodologyOf());
    const inner = fixtureSource(() => "500");
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      stock: {
        kinds: ["point"],
        compute: async (request) => ({
          ...(await inner.compute(request)),
          period_start: "2027-03-01T00:00:00Z",
        }),
      },
    };
    await expect(runSnapshot(env.ctx, "2027-03-01")).rejects.toThrow(
      `source stock for ${POINT} returned a period_start for a point`,
    );
  });

  it("refuses a flow bound to a source that computes only points, before computing anything", async () => {
    const env = makeEnv(methodologyOf());
    env.ctx.adapters.sources = { ...env.ctx.adapters.sources, shipments: fixtureSource(() => "1") };
    expect(checkSources(env.ctx.methodology, env.ctx.adapters.sources)).toEqual([
      `${FLOW} is a flow, and source shipments computes point`,
    ]);
    await expect(runSnapshot(env.ctx, "2027-03-01")).rejects.toThrow(
      `${FLOW} is a flow, and source shipments computes point`,
    );
    expect(env.store.list(FEED)[0]?.compute).toBeUndefined();
    const { shipments: _gone, ...rest } = env.ctx.adapters.sources;
    expect(checkSources(env.ctx.methodology, rest)).toEqual([
      "no metric source registered for shipments",
    ]);
  });
});

describe("the flow rules in the engine", () => {
  const metric = methodologyOf().metrics[1] as Methodology["metrics"][number];
  const base = {
    metric,
    frozen: false,
    date: "2027-03-05",
    thresholdByValue: null,
    releasedAt: "2027-03-06T00:31:00Z",
  };

  it("refuses a previous release whose kind differs, and a flow value with no period_start", () => {
    const previous = {
      metric_key: FLOW,
      date: "2027-03-04",
      published_value: "1",
      value_as_of: "2027-03-04",
      released_at: "2027-03-05T00:31:00Z",
    };
    expect(() => decideMetric({ ...base, value: null, previous })).toThrow(
      `${FLOW} is a flow, but its previous release has no period`,
    );
    const point = methodologyOf().metrics[0] as Methodology["metrics"][number];
    expect(() =>
      decideMetric({
        ...base,
        metric: point,
        value: null,
        previous: {
          ...previous,
          period_start: "2027-03-04T00:00:00Z",
          period_end: "2027-03-05T00:00:00Z",
        },
      }),
    ).toThrow(`${POINT} is a point, but its previous release has a period`);
    expect(() =>
      decideMetric({
        ...base,
        value: { metric_key: FLOW, cutoff: "2027-03-06T00:00:00Z", value: "1", input_hashes: [] },
        previous: null,
      }),
    ).toThrow(`the true value of flow ${FLOW} has no period_start`);
  });

  it("refuses to decide a gated flow whose source gave no contributions, rather than hold it", () => {
    const gated = { ...metric, rule: { ...metric.rule, min_contributors: "2" } };
    const value = {
      metric_key: FLOW,
      cutoff: "2027-03-06T00:00:00Z",
      period_start: "2027-03-05T00:00:00Z",
      value: "7",
      input_hashes: [],
    };
    expect(() => decideMetric({ ...base, metric: gated, value, previous: null })).toThrow(
      `${FLOW} is a flow with min_contributors and the source returned no per-contributor values; it cannot be held for that`,
    );
    const released = decideMetric({
      ...base,
      metric: gated,
      value: {
        ...value,
        contributions: ["a", "b"].map((id) => ({
          contributor_id: id,
          value: "1",
          disclosure: null,
        })),
      },
      previous: null,
    });
    expect(released.decision.action).toBe("release");
  });
});

describe("checkMethodology refuses flow rules that only points have", () => {
  const flowWith = (edit: (m: Record<string, unknown>) => void) => {
    const doc = widgets();
    const flow = (doc.metrics as Record<string, unknown>[])[1] as Record<string, unknown>;
    edit(flow);
    return checkMethodology(doc);
  };

  it("needs series_start on a flow", () => {
    expect(flowWith((f) => delete f.series_start)[0]).toBe(`${FLOW}: a flow needs series_start`);
  });

  it("refuses never_decrease, a holdout and max_share on a flow", () => {
    const rule = (part: Partial<Rule>) => (f: Record<string, unknown>) => {
      f.rule = { ...OFF, ...part };
    };
    expect(flowWith(rule({ never_decrease: true }))[0]).toBe(
      `${FLOW}: never_decrease is defined on points and must be off on a flow`,
    );
    expect(flowWith(rule({ max_share: "0.3" }))[0]).toBe(
      `${FLOW}: max_share is defined on points and must be off on a flow`,
    );
    expect(
      flowWith(
        rule({
          large_change_holdout: {
            threshold_by: null,
            steps: [{ at_least: "0", threshold: "5" }],
            exempt: [],
          },
        }),
      )[0],
    ).toBe(`${FLOW}: large_change_holdout is defined on points and must be off on a flow`);
  });

  it("refuses a holdout whose threshold_by names a flow", () => {
    const doc = widgets();
    const point = (doc.metrics as Record<string, unknown>[])[0] as Record<string, unknown>;
    point.rule = {
      ...OFF,
      large_change_holdout: {
        threshold_by: FLOW,
        steps: [{ at_least: "0", threshold: "5" }],
        exempt: [],
      },
    };
    expect(checkMethodology(doc)).toEqual([`${POINT}: threshold_by names the flow ${FLOW}`]);
  });

  it("refuses a profile key whose kind or unit differs from the profile", () => {
    const m = exampleMethodology();
    const issued = m.metrics.map((x) =>
      x.key === "equity/shares_issued" ? { ...x, unit: "count" } : x,
    );
    expect(checkMethodology({ ...m, metrics: issued })).toEqual([
      "equity/shares_issued: unit count is not the profile's shares (equity/0.1)",
    ]);
    const holders = m.metrics.map((x) =>
      x.key === "equity/holders_count"
        ? {
            ...x,
            kind: "flow",
            series_start: "2026-12-31",
            rule: { ...x.rule, round_down: null },
          }
        : x,
    );
    expect(checkMethodology({ ...m, metrics: holders })).toEqual([
      "equity/holders_count: kind flow is not the profile's point (equity/0.1)",
    ]);
  });
});
