/**
 * Flows in the publisher (SPEC.md 3.3 and 8): each release covers `[P, E)`,
 * from the end of the last released period (or `series_start`) to the end of
 * the value date; a hold repeats the last release's value, period,
 * `value_as_of` and `released_at`; a correction recomputes its item's period.
 */
import { describe, expect, it } from "vitest";
import { latestBySeries } from "../../src/consumer/index.js";
import { sha256Hex, utf8 } from "../../src/core/index.js";
import { ed25519SeedSigner } from "../../src/core/signing.js";
import type { CadfItem } from "../../src/core/types.js";
import { isoSeconds } from "../../src/internal/time.js";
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
  type MetricValue,
  methodologyHash,
  type PublisherContext,
  PublisherError,
  parseMethodology,
  previewNextReleases,
  type ReleaseRule,
  runCorrection,
  runSnapshot,
} from "../../src/publisher/index.js";
import { decideMetric, flowPeriod } from "../../src/rules/index.js";
import { type SeriesSnapshot, seriesProblems, validateDocument } from "../../src/validate/index.js";
import { ledgerWith } from "../helpers/delegate.js";
import { exampleMethodology } from "../helpers/feed.js";
import { addDays, at } from "../helpers/time.js";

const FLOW = "example.com/widgets_shipped";
const POINT = "example.com/widgets_count";
const FEED = "widgets";
/** The asset as a series key has it. */
const ASSET_KEY = "registry-scoped/example%3Awidgets";
const ASSET = { id_scheme: "registry-scoped", id: "example:widgets", asset_class: "equity" };

type Rule = ReleaseRule;

const OFF: Rule = {};

/** A methodology with one point and one flow, both daily unless `rule` says otherwise. */
function widgets(
  rule: Rule = {},
  opts: { name?: string; seriesStart?: string } = {},
): Record<string, unknown> {
  return {
    name: opts.name ?? "widgets-0.1",
    feed_id: FEED,
    spec_version: "0.6",
    description: "Widgets in stock and widgets shipped.",
    freeze_tags: [],
    metrics: [
      {
        key: POINT,
        kind: "point",
        unit: "count",
        profile: "equity-aggregate/0.1",
        source_key: "stock",
        source_params: {},
        description: "Widgets in stock at the cutoff.",
        dimensions: {},
        asset: ASSET,
        aggregation: "publisher",
        tags: [],
        rule: OFF,
      },
      {
        key: FLOW,
        kind: "flow",
        unit: "count",
        profile: "equity-aggregate/0.1",
        source_key: "shipments",
        source_params: {},
        description: "Widgets shipped in the item's period.",
        dimensions: {},
        asset: ASSET,
        aggregation: "publisher",
        tags: [],
        series_start: opts.seriesStart ?? "2027-03-01T00:00:00Z",
        rule: { ...OFF, ...rule },
      },
    ],
  };
}

function methodologyOf(rule: Rule = {}, opts: { name?: string; seriesStart?: string } = {}) {
  return parseMethodology(JSON.stringify(widgets(rule, opts)));
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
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

function makeEnv(methodology: Methodology, feedStart = "2027-03-02T00:00:00Z"): Env {
  const clock = new ManualClock(at(feedStart, "00:31:00"));
  const store = new MemoryStore();
  const amounts = new Map<string, DayAmount>();
  const requests: string[] = [];
  const daily = dailySumSource((_k, date) => amounts.get(date) ?? "10");
  const shipments: MetricSource = {
    kinds: ["flow"],
    async compute(request) {
      if (request.kind === "flow") {
        requests.push(`${isoSeconds(request.period.start)}/${isoSeconds(request.period.end)}`);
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
      methodologyUrl: (name) => `https://feed.example.test/methodology/${name}`,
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
  for (let asOf = from; asOf <= through; asOf = addDays(asOf, 1)) {
    env.clock.set(at(asOf, "00:31:00"));
    await runSnapshot(env.ctx, asOf);
  }
}

describe("flow periods (flowPeriod)", () => {
  const flow = (rule: Rule = {}, series_start = "2027-03-01T00:00:00Z") => ({
    key: FLOW,
    asset: ASSET,
    series_start,
    rule,
  });

  it("starts at series_start, then where the last release ended, and ends at the instant that is due", () => {
    expect(flowPeriod(flow(), "2027-03-02T00:00:00Z", null)).toEqual({
      start: "2027-03-01T00:00:00Z",
      end: "2027-03-02T00:00:00Z",
    });
    // A feed that starts after series_start: the first period covers the time since.
    expect(flowPeriod(flow(), "2027-03-05T09:30:00Z", null)).toEqual({
      start: "2027-03-01T00:00:00Z",
      end: "2027-03-05T09:30:00Z",
    });
    expect(
      flowPeriod(flow({ lag: "P2D" }), "2027-03-11T00:00:00Z", {
        period_end: "2027-03-07T00:00:00Z",
      }),
    ).toEqual({ start: "2027-03-07T00:00:00Z", end: "2027-03-09T00:00:00Z" });
    expect(
      flowPeriod(
        flow({ schedule: { every: "PT6H", from: "2027-03-01T00:00:00Z" } }),
        "2027-03-02T07:00:00Z",
        { period_end: "2027-03-02T00:00:00Z" },
      ),
    ).toEqual({ start: "2027-03-02T00:00:00Z", end: "2027-03-02T06:00:00Z" });
  });

  it("is null when nothing is due after the last release: before series_start, or after a raised lag", () => {
    expect(flowPeriod(flow({}, "2027-03-06T00:00:00Z"), "2027-03-05T00:00:00Z", null)).toBeNull();
    expect(
      flowPeriod(flow({ lag: "P1D" }, "2027-03-05T00:00:00Z"), "2027-03-06T00:00:00Z", null),
    ).toBeNull();
    const previous = { period_end: "2027-03-10T00:00:00Z" };
    expect(flowPeriod(flow({ lag: "P1D" }), "2027-03-11T00:00:00Z", previous)).toBeNull();
    expect(flowPeriod(flow({ lag: "P3D" }), "2027-03-12T00:00:00Z", previous)).toBeNull();
  });

  it("refuses a previous release with no period, and a flow without series_start", () => {
    expect(() => flowPeriod(flow(), "2027-03-05T00:00:00Z", {})).toThrow(/no period_end/);
    expect(() => flowPeriod({ key: FLOW, asset: ASSET }, "2027-03-05T00:00:00Z", null)).toThrow(
      /no series_start/,
    );
  });
});

describe("dailySumSource", () => {
  const request = (start: string, end: string) => ({
    kind: "flow" as const,
    metric_key: FLOW,
    asset: ASSET,
    period: { start: new Date(addDays(start, -1)), end: new Date(addDays(end, -1)) },
    params: {},
  });

  it("telescopes: adjacent periods add up to their union, contributor by contributor", async () => {
    const parts = (asOf: string): DayAmount => {
      const n = Number(asOf.slice(8, 10));
      const contributions: Contribution[] = [
        { contributor_id: "a", value: String(n), disclosure: null },
        { contributor_id: "b", value: String(2 * n), disclosure: null },
      ];
      return { value: String(3 * n), contributions };
    };
    const source = dailySumSource((_k, asOf) => parts(asOf));
    const one = await source.compute(request("2027-03-02T00:00:00Z", "2027-03-04T00:00:00Z"));
    const two = await source.compute(request("2027-03-04T00:00:00Z", "2027-03-07T00:00:00Z"));
    const union = await source.compute(request("2027-03-02T00:00:00Z", "2027-03-07T00:00:00Z"));
    expect(BigInt(one?.value ?? 0) + BigInt(two?.value ?? 0)).toBe(BigInt(union?.value ?? 0));
    expect(union?.value).toBe(String(3 * (1 + 2 + 3 + 4 + 5)));
    expect(union?.contributions).toEqual([
      { contributor_id: "a", value: "15", disclosure: null },
      { contributor_id: "b", value: "30", disclosure: null },
    ]);
    expect(union).toMatchObject({
      cutoff: "2027-03-06T00:00:00Z",
      period_start: "2027-03-01T00:00:00Z",
    });
    expect(union?.input_hashes.map((h) => h.input)).toEqual([
      `${FLOW}:${ASSET_KEY}@2027-03-01T00:00:00Z/2027-03-06T00:00:00Z`,
    ]);
  });

  it("refuses a point request, a missing day and a period off the day grid", async () => {
    const source = dailySumSource((_k, date) => (date === "2027-03-02" ? undefined : "1"));
    expect(source.kinds).toEqual(["flow"]);
    await expect(
      source.compute({
        kind: "point",
        metric_key: FLOW,
        asset: ASSET,
        cutoff: new Date(),
        params: {},
      }),
    ).rejects.toThrow(
      "daily sum: example.com/widgets_shipped is a point, which it does not compute",
    );
    await expect(
      source.compute(request("2027-03-02T00:00:00Z", "2027-03-04T00:00:00Z")),
    ).rejects.toThrow(
      "no amount for example.com/widgets_shipped:registry-scoped/example%3Awidgets on 2027-03-02",
    );
    await expect(
      source.compute({
        ...request("2027-03-04T00:00:00Z", "2027-03-05T00:00:00Z"),
        period: {
          start: new Date("2027-03-03T00:00:00Z"),
          end: new Date("2027-03-04T12:00:00Z"),
        },
      }),
    ).rejects.toThrow(/is not whole UTC days/);
  });

  it("the point fixture refuses a flow request", async () => {
    await expect(
      fixtureSource(() => "1").compute(request("2027-03-02T00:00:00Z", "2027-03-03T00:00:00Z")),
    ).rejects.toThrow("fixture: example.com/widgets_shipped is a flow, which it does not compute");
  });
});

describe("publishing a flow", () => {
  it("releases one daily period per snapshot, contiguous from series_start", async () => {
    const env = makeEnv(methodologyOf());
    env.amounts.set("2027-03-02", "7");
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-04T00:00:00Z");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-02/2027-03-03",
      "2027-03-03/2027-03-04",
    ]);
    expect(items.map((i) => i.value)).toEqual(["10", "7", "10"]);
    expect(items.map((i) => i.release.value_as_of)).toEqual([
      "2027-03-02T00:00:00Z",
      "2027-03-03T00:00:00Z",
      "2027-03-04T00:00:00Z",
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
    const computed = env.store
      .list(FEED)[1]
      ?.compute?.values.find((v) => v.metric_key === `${FLOW}:${ASSET_KEY}`);
    expect(computed).toMatchObject({
      period_start: "2027-03-02T00:00:00Z",
      cutoff: "2027-03-03T00:00:00Z",
      value: "7",
    });
  });

  it("starts the first release at series_start when the feed starts later", async () => {
    const env = makeEnv(methodologyOf(), "2027-03-06T00:00:00Z");
    await runDays(env, "2027-03-06T00:00:00Z", "2027-03-07T00:00:00Z");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual(["2027-03-01/2027-03-06", "2027-03-06/2027-03-07"]);
    expect(items[0]?.value).toBe("50");
  });

  it("publishes nothing while the value date is before series_start", async () => {
    const env = makeEnv(methodologyOf({}, { seriesStart: "2027-03-03T00:00:00Z" }));
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-04T00:00:00Z");
    expect(flowItems(env).map(periodOf)).toEqual(["2027-03-03/2027-03-04"]);
    const first = env.store
      .list(FEED)[0]
      ?.decide?.decisions.find((d) => d.metric_key === `${FLOW}:${ASSET_KEY}`);
    expect(first?.outcomes).toEqual(["no_value", "absent"]);
  });

  it("with a lag of two days, each release covers the day two days before the snapshot", async () => {
    const env = makeEnv(methodologyOf({ lag: "P2D" }));
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-05T00:00:00Z");
    const items = flowItems(env);
    expect(items.map((i) => i.as_of)).toEqual(["2027-03-04T00:00:00Z", "2027-03-05T00:00:00Z"]);
    expect(items.map(periodOf)).toEqual(["2027-03-01/2027-03-02", "2027-03-02/2027-03-03"]);
    expect(items[0]?.privacy?.suppression).toBe("none");
  });

  it("on a quarterly schedule, holds between quarter ends and then releases the whole quarter", async () => {
    const env = makeEnv(
      methodologyOf(
        { schedule: { every: "P3M", from: "2026-01-01T00:00:00Z" } },
        { seriesStart: "2027-01-01T00:00:00Z" },
      ),
    );
    await runDays(env, "2027-03-31T00:00:00Z", "2027-04-02T00:00:00Z");
    const items = flowItems(env);
    // Nothing before the first release day; the release covers the quarter; the next day holds it.
    expect(items.map((i) => i.as_of)).toEqual(["2027-04-01T00:00:00Z", "2027-04-02T00:00:00Z"]);
    expect(items.map(periodOf)).toEqual(["2027-01-01/2027-04-01", "2027-01-01/2027-04-01"]);
    expect(items[0]?.value).toBe(String(10 * 90));
    expect(items[1]?.value).toBe(items[0]?.value);
    expect(items[1]?.release).toEqual({
      ...items[0]?.release,
      next_release_not_before: "2027-07-01T00:00:00Z",
    });
    // The source is asked only on the release day.
    expect(env.requests).toEqual(["2027-01-01T00:00:00Z/2027-04-01T00:00:00Z"]);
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
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-05T00:00:00Z");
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
    expect(items[2]?.release.value_as_of).toBe("2027-03-02T00:00:00Z");
    const held = env.store
      .list(FEED)[1]
      ?.decide?.decisions.find((d) => d.metric_key === `${FLOW}:${ASSET_KEY}`);
    expect(held?.outcomes).toEqual(["min_contributors_not_met"]);
    expect(env.requests.slice(1)).toEqual([
      "2027-03-02T00:00:00Z/2027-03-03T00:00:00Z",
      "2027-03-02T00:00:00Z/2027-03-04T00:00:00Z",
      "2027-03-02T00:00:00Z/2027-03-05T00:00:00Z",
    ]);
  });

  it("refuses round_down on a flow: rounded periods would not add up", () => {
    expect(() => methodologyOf({ round_down: "4" })).toThrow(
      `${FLOW}: round_down is for points and must be left out on a flow`,
    );
  });

  it("holds while frozen, and the release after unfreezing spans the frozen days", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-02T00:00:00Z");
    env.ctx.methodology = methodologyOf({ freeze: true }, { name: "widgets-0.1-frozen" });
    await runDays(env, "2027-03-03T00:00:00Z", "2027-03-04T00:00:00Z");
    env.ctx.methodology = methodologyOf({}, { name: "widgets-0.2" });
    await runDays(env, "2027-03-05T00:00:00Z", "2027-03-05T00:00:00Z");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-01/2027-03-02",
      "2027-03-01/2027-03-02",
      "2027-03-02/2027-03-05",
    ]);
    expect(items[3]?.value).toBe("30");
    expect(items[1]?.privacy?.suppression).toBe("freeze");
    expect(items[1]?.release.next_release_not_before).toBeUndefined();
    // A frozen flow's source is not called.
    expect(env.requests).toHaveLength(2);
  });

  it("holds, never emitting an empty period, when a new methodology raises the lag", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-03T00:00:00Z");
    env.ctx.methodology = methodologyOf({ lag: "P2D" }, { name: "widgets-0.2" });
    await runDays(env, "2027-03-04T00:00:00Z", "2027-03-06T00:00:00Z");
    const items = flowItems(env);
    expect(items.map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-02/2027-03-03",
      // 03-03 and 03-04 under lag 2 end at 03-02 and 03-03: nothing after P, so held.
      "2027-03-02/2027-03-03",
      "2027-03-02/2027-03-03",
      "2027-03-03/2027-03-04",
    ]);
    const held = env.store
      .list(FEED)[2]
      ?.decide?.decisions.find((d) => d.metric_key === `${FLOW}:${ASSET_KEY}`);
    expect(held?.outcomes).toEqual(["not_due"]);
    expect(items[2]?.release.value_as_of).toBe("2027-03-03T00:00:00Z");
  });

  it("a correction recomputes its item's period, and later holds repeat the corrected value", async () => {
    const env = makeEnv(
      methodologyOf(
        { schedule: { every: "P3M", from: "2026-01-01T00:00:00Z" } },
        { seriesStart: "2027-01-01T00:00:00Z" },
      ),
    );
    await runDays(env, "2027-04-01T00:00:00Z", "2027-04-02T00:00:00Z");
    // Two days of the quarter were counted short; the correction recomputes the same period.
    env.amounts.set("2027-02-10", "110");
    env.clock.set("2027-04-02T09:00:00Z");
    const corrected = await runCorrection(env.ctx, "2027-04-01T00:00:00Z", [FLOW]);
    const fixed = corrected.state.sign?.items[0];
    expect(periodOf(fixed)).toBe("2027-01-01/2027-04-01");
    expect(fixed?.value).toBe(String(10 * 90 + 100));
    expect(fixed?.replaces).toBe(`${FEED}:${FLOW}:${ASSET_KEY}:all:2027-04-01T00:00:00Z`);
    expect(fixed?.release.released_at).toBe("2027-04-02T09:00:00Z");
    expect(env.requests.at(-1)).toBe("2027-01-01T00:00:00Z/2027-04-01T00:00:00Z");
    await runDays(env, "2027-04-03T00:00:00Z", "2027-04-03T00:00:00Z");
    const items = flowItems(env);
    // The hold published before the correction keeps the earlier value; the one after repeats it.
    expect(items.map((i) => [i.item_id.split(":all:")[1], i.value])).toEqual([
      ["2027-04-01T00:00:00Z", "900"],
      ["2027-04-01T00:00:00Z:r2", "1000"],
      ["2027-04-02T00:00:00Z", "900"],
      ["2027-04-03T00:00:00Z", "1000"],
    ]);
    expect(items[3]?.release.released_at).toBe("2027-04-02T09:00:00Z");
    expect(periodOf(items[3])).toBe("2027-01-01/2027-04-01");
  });

  /** One released flow item, and the time it was released at. */
  async function released() {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-02T00:00:00Z");
    return {
      env,
      at: "2027-03-02T00:31:00Z",
      key: { feed_id: FEED, as_of: "2027-03-02T00:00:00Z" },
    };
  }

  it.each([
    ["in the same second", "2027-03-02T00:31:00.900Z"],
    ["by a clock that is behind", "2027-03-02T00:21:00Z"],
  ])("a flow is not corrected %s as its release, and nothing is opened", async (_how, now) => {
    const { env, at, key } = await released();
    env.clock.set(now);
    const error = await runCorrection(env.ctx, key.as_of, [FLOW]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CorrectionTooEarlyError);
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(errorContext(error).code).toBe("correction_too_early");
    expect(String(error)).toContain(at);
    expect(await env.store.loadSnapshot({ ...key, revision: 2 })).toBeNull();
    // One second later the flow can be corrected.
    env.clock.set("2027-03-02T00:31:01Z");
    await runCorrection(env.ctx, key.as_of, [FLOW]);
    expect(flowItems(env).at(-1)?.release.released_at).toBe("2027-03-02T00:31:01Z");
  });

  it("a correction does not wait for a later snapshot that is decided and not in the log", async () => {
    const env = makeEnv(
      methodologyOf(
        { schedule: { every: "P3M", from: "2026-01-01T00:00:00Z" } },
        { seriesStart: "2027-01-01T00:00:00Z" },
      ),
    );
    await runDays(env, "2027-04-01T00:00:00Z", "2027-04-01T00:00:00Z");
    // The next snapshot holds the flow. It is decided, and the process stops there.
    env.clock.set("2027-04-02T00:31:00Z");
    const { appendLog } = env.store;
    env.store.appendLog = () => Promise.reject(new Error("stopped"));
    await expect(runSnapshot(env.ctx, "2027-04-02T00:00:00Z")).rejects.toThrow("stopped");
    env.store.appendLog = appendLog;
    env.amounts.set("2027-03-31", "25");
    await runCorrection(env.ctx, "2027-04-01T00:00:00Z", [FLOW]);
    await runSnapshot(env.ctx, "2027-04-02T00:00:00Z");
    // The hold repeats the release it was decided from; its earlier released_at says so.
    const items = flowItems(env);
    expect(items.map((i) => [i.item_id.split(":all:")[1], i.value])).toEqual([
      ["2027-04-01T00:00:00Z", "900"],
      ["2027-04-01T00:00:00Z:r2", "915"],
      ["2027-04-02T00:00:00Z", "900"],
    ]);
    expect(latestBySeries(items).map((i) => i.value)).toEqual(["915"]);
  });

  it("a day waits for an earlier day that is decided and not in the log", async () => {
    const env = makeEnv(
      methodologyOf(
        { schedule: { every: "P3M", from: "2026-01-01T00:00:00Z" } },
        { seriesStart: "2027-01-01T00:00:00Z" },
      ),
      "2027-03-31T00:00:00Z",
    );
    await runDays(env, "2027-03-31T00:00:00Z", "2027-03-31T00:00:00Z");
    // The quarter ends: the day releases the flow, and the ledger is down.
    env.clock.set("2027-04-01T00:31:00Z");
    const { ledger } = env.ctx.adapters;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      activeDeclarations: () => Promise.reject(new Error("ledger unavailable")),
    });
    await expect(runSnapshot(env.ctx, "2027-04-01T00:00:00Z")).rejects.toThrow(
      "ledger unavailable",
    );
    env.ctx.adapters.ledger = ledger;
    // The next day would hold that release, so it is not recorded before it.
    env.clock.set("2027-04-02T00:31:00Z");
    const early = await runSnapshot(env.ctx, "2027-04-02T00:00:00Z").catch((e: unknown) => e);
    expect(early).toBeInstanceOf(LogEntryHeldError);
    expect(String(early)).toContain(
      "snapshot 2027-04-01T00:00:00Z r1 is decided and not in the feed's log",
    );
    const next = { feed_id: FEED, as_of: "2027-04-02T00:00:00Z", revision: 1 };
    expect(await env.store.loadSnapshot(next)).toBeNull();
    await runSnapshot(env.ctx, "2027-04-01T00:00:00Z");
    await runSnapshot(env.ctx, "2027-04-02T00:00:00Z");
    const log = await env.store.loadLog(FEED);
    expect(log.map((r) => r.key.as_of)).toEqual([
      "2027-03-31T00:00:00Z",
      "2027-04-01T00:00:00Z",
      "2027-04-02T00:00:00Z",
    ]);
    expect(flowItems(env).map(periodOf)).toEqual([
      "2027-01-01/2027-04-01",
      "2027-01-01/2027-04-01",
    ]);
  });

  it("a correction does not wait for a later day that was decided with no items", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-02T00:00:00Z");
    // The next methodology has one metric, which has not been released yet.
    const next = widgets({}, { name: "widgets-0.2" }) as { metrics: Record<string, unknown>[] };
    const rule = { schedule: { every: "P3M", from: "2027-04-01T00:00:00Z" } };
    next.metrics = [{ ...next.metrics[0], key: "example.com/widgets_returned", rule }];
    env.clock.set("2027-03-03T00:31:00Z");
    const ctx = { ...env.ctx, methodology: parseMethodology(JSON.stringify(next)) };
    expect((await runSnapshot(ctx, "2027-03-03T00:00:00Z")).status).toBe("empty");
    expect((await runCorrection(env.ctx, "2027-03-02T00:00:00Z", [POINT])).status).toBe(
      "published",
    );
  });

  it("a point is corrected after its release too", async () => {
    const { env, key } = await released();
    await expect(runCorrection(env.ctx, key.as_of, [POINT])).rejects.toThrow(
      CorrectionTooEarlyError,
    );
    env.clock.set("2027-03-02T00:31:01Z");
    expect((await runCorrection(env.ctx, key.as_of, [POINT])).status).toBe("published");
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
    await expect(runCorrection(env.ctx, key.as_of, [FLOW])).rejects.toThrow(
      CorrectionTooEarlyError,
    );
    const second = { ...key, revision: 2 };
    expect((await env.store.loadSnapshot(second))?.decide).toBeUndefined();
    // Still too early: refused again, and the sources are not asked for nothing.
    await expect(runCorrection(env.ctx, key.as_of, [FLOW], { revision: 2 })).rejects.toThrow(
      CorrectionTooEarlyError,
    );
    expect(asked).toBe(1);
    env.ctx.adapters.sources = { ...env.ctx.adapters.sources, shipments };
    env.clock.set("2027-03-02T01:00:00Z");
    const done = await runCorrection(env.ctx, key.as_of, [FLOW], { revision: 2 });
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
    await expect(runCorrection(ctx, key.as_of, [FLOW])).rejects.toMatchObject({
      code: "methodology_invalid",
    });
    expect((await env.store.loadSnapshot({ ...key, revision: 2 }))?.anchor).toBeUndefined();
  });

  it("a hold decided while a correction is decided but not anchored repeats the anchored revision", async () => {
    const env = makeEnv(
      methodologyOf(
        { schedule: { every: "P3M", from: "2026-01-01T00:00:00Z" } },
        { seriesStart: "2027-01-01T00:00:00Z" },
      ),
    );
    await runDays(env, "2027-04-01T00:00:00Z", "2027-04-02T00:00:00Z");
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
    await expect(runCorrection(env.ctx, "2027-04-01T00:00:00Z", [FLOW])).rejects.toThrow(
      "store unavailable",
    );
    fail = false;
    // The next day is decided before the correction resumes: its hold repeats revision 1.
    await runDays(env, "2027-04-03T00:00:00Z", "2027-04-03T00:00:00Z");
    env.clock.set("2027-04-03T09:00:00Z");
    await runCorrection(env.ctx, "2027-04-01T00:00:00Z", [FLOW], { revision: 2 });
    await runDays(env, "2027-04-04T00:00:00Z", "2027-04-04T00:00:00Z");
    const items = flowItems(env);
    expect(items.map((i) => [i.item_id.split(":all:")[1], i.value])).toEqual([
      ["2027-04-01T00:00:00Z", "900"],
      ["2027-04-01T00:00:00Z:r2", "1000"],
      ["2027-04-02T00:00:00Z", "900"],
      ["2027-04-03T00:00:00Z", "900"],
      ["2027-04-04T00:00:00Z", "1000"],
    ]);
    // And the series validates: each hold repeats the latest revision recorded before it.
    const archives = new Map<string, SeriesSnapshot[]>();
    for (const s of env.store.list(FEED)) {
      if (!s.decide || !s.anchor) continue;
      archives.set(s.key.as_of, [
        ...(archives.get(s.key.as_of) ?? []),
        {
          revision: String(s.key.revision),
          items: s.decide.items,
        },
      ]);
    }
    // Every snapshot of the feed is read, as its log would list them.
    const found = seriesProblems({
      archives,
      asOfs: [...archives.keys()],
      methodology: () => env.ctx.methodology,
    });
    expect(found.errors).toEqual([]);
  });

  it("refuses to decide a date before one already decided, so periods never overlap", async () => {
    const env = makeEnv(methodologyOf(), "2027-03-04T00:00:00Z");
    await runDays(env, "2027-03-04T00:00:00Z", "2027-03-04T00:00:00Z");
    expect(flowItems(env).map(periodOf)).toEqual(["2027-03-01/2027-03-04"]);
    await expect(runSnapshot(env.ctx, "2027-03-03T00:00:00Z")).rejects.toThrow(
      "snapshot 2027-03-03T00:00:00Z: 2027-03-04T00:00:00Z is already decided; a new snapshot is later than every earlier one, and a past one changes only through a correction",
    );
    expect(env.store.list(FEED).some((s) => s.key.as_of === "2027-03-03T00:00:00Z")).toBe(false);
  });

  it("computes a flow again when an earlier day was released after its compute step", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-02T00:00:00Z");
    // A day is skipped, and the next one stops between its compute and decide steps, twice.
    env.clock.set("2027-03-04T00:31:00Z");
    const { archive } = env.ctx.adapters;
    env.ctx.adapters.archive = { put: () => Promise.reject(new Error("archive unavailable")) };
    for (let i = 0; i < 2; i++)
      await expect(runSnapshot(env.ctx, "2027-03-04T00:00:00Z")).rejects.toThrow(
        "archive unavailable",
      );
    env.ctx.adapters.archive = archive;
    // The skipped day releases its part of that period.
    await runSnapshot(env.ctx, "2027-03-03T00:00:00Z");
    await runSnapshot(env.ctx, "2027-03-04T00:00:00Z");
    expect(flowItems(env).map((i) => `${periodOf(i)} ${i.value}`)).toEqual([
      "2027-03-01/2027-03-02 10",
      "2027-03-02/2027-03-03 10",
      "2027-03-03/2027-03-04 10",
    ]);
    // A saved value whose period stands is not computed again.
    expect(env.requests).toEqual([
      "2027-03-01T00:00:00Z/2027-03-02T00:00:00Z",
      "2027-03-02T00:00:00Z/2027-03-04T00:00:00Z",
      "2027-03-02T00:00:00Z/2027-03-03T00:00:00Z",
      "2027-03-03T00:00:00Z/2027-03-04T00:00:00Z",
    ]);
  });

  it("refuses to correct a held flow item", async () => {
    const env = makeEnv(methodologyOf({ min_contributors: "1" }));
    env.amounts.set("2027-03-01", {
      value: "10",
      contributions: [{ contributor_id: "a", value: "10", disclosure: null }],
    });
    env.amounts.set("2027-03-02", { value: "0", contributions: [] });
    await runDays(env, "2027-03-02T00:00:00Z", "2027-03-03T00:00:00Z");
    expect(flowItems(env).map(periodOf)).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-01/2027-03-02",
    ]);
    await expect(runCorrection(env.ctx, "2027-03-03T00:00:00Z", [FLOW])).rejects.toThrow(
      `correction of ${FLOW}:${ASSET_KEY}: the rule holds it (min_contributors-1: 0 contributed); nothing to correct`,
    );
  });

  it("skips flows in the preview, and computes none for it", async () => {
    const file = widgets({ schedule: { every: "P1M", from: "2027-03-01T00:00:00Z" } });
    const [point] = file.metrics as Record<string, unknown>[];
    if (point) point.rule = { schedule: { every: "P1M", from: "2027-03-01T00:00:00Z" } };
    const env = makeEnv(parseMethodology(JSON.stringify(file)));
    const previews = await previewNextReleases(env.ctx, "2027-03-06T00:00:00Z");
    expect(previews.map((p) => p.metricKey)).toEqual([`${POINT}:${ASSET_KEY}`]);
    expect(env.requests).toEqual([]);
  });
});

describe("sources a flow refuses", () => {
  const wrong = (env: Env, edit: (v: MetricValue) => object) => {
    const inner = dailySumSource(() => "1");
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      shipments: {
        kinds: ["flow"],
        compute: async (request) => {
          const value = must(await inner.compute(request));
          return { ...value, ...edit(value) } as MetricValue;
        },
      },
    };
  };

  it("refuses a value that does not echo the requested period", async () => {
    const env = makeEnv(methodologyOf());
    wrong(env, () => ({ period_start: "2027-02-28T00:00:00Z" }));
    await expect(runSnapshot(env.ctx, "2027-03-02T00:00:00Z")).rejects.toThrow(
      `source shipments for ${FLOW}:${ASSET_KEY} returned period_start 2027-02-28T00:00:00Z, not at or after 2027-03-01T00:00:00Z`,
    );
    const noStart = makeEnv(methodologyOf());
    wrong(noStart, () => ({ period_start: undefined }));
    await expect(runSnapshot(noStart.ctx, "2027-03-02T00:00:00Z")).rejects.toThrow(
      /returned period_start undefined/,
    );
    const cutoff = makeEnv(methodologyOf());
    wrong(cutoff, () => ({ cutoff: "2027-03-03T00:00:00Z" }));
    await expect(runSnapshot(cutoff.ctx, "2027-03-02T00:00:00Z")).rejects.toThrow(
      `source shipments for ${FLOW}:${ASSET_KEY} returned cutoff 2027-03-03T00:00:00Z, not at or before 2027-03-02T00:00:00Z`,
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
          ...must(await inner.compute(request)),
          period_start: "2027-03-01T00:00:00Z",
        }),
      },
    };
    await expect(runSnapshot(env.ctx, "2027-03-02T00:00:00Z")).rejects.toThrow(
      `source stock for ${POINT}:${ASSET_KEY} returned a period_start for a point`,
    );
  });

  it("refuses a flow bound to a source that computes only points, before computing anything", async () => {
    const env = makeEnv(methodologyOf());
    env.ctx.adapters.sources = { ...env.ctx.adapters.sources, shipments: fixtureSource(() => "1") };
    expect(checkSources(env.ctx.methodology, env.ctx.adapters.sources)).toEqual([
      `${FLOW}:${ASSET_KEY} is a flow, and source shipments computes point`,
    ]);
    await expect(runSnapshot(env.ctx, "2027-03-02T00:00:00Z")).rejects.toThrow(
      `${FLOW}:${ASSET_KEY} is a flow, and source shipments computes point`,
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
    asOf: "2027-03-06T00:00:00Z",
    thresholdByValue: null,
    releasedAt: "2027-03-06T00:31:00Z",
  };

  it("refuses a previous release whose kind differs, and a flow value with no period_start", () => {
    const previous = {
      metric_key: FLOW,
      as_of: "2027-03-05T00:00:00Z",
      published_value: "1",
      value_as_of: "2027-03-05T00:00:00Z",
      released_at: "2027-03-05T00:31:00Z",
    };
    expect(() => decideMetric({ ...base, value: null, previous })).toThrow(
      `${FLOW}:${ASSET_KEY} is a flow, but its previous release has no period`,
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
    ).toThrow(`${POINT}:${ASSET_KEY} is a point, but its previous release has a period`);
    expect(() =>
      decideMetric({
        ...base,
        value: { metric_key: FLOW, cutoff: "2027-03-06T00:00:00Z", value: "1", input_hashes: [] },
        previous: null,
      }),
    ).toThrow(`the true value of flow ${FLOW}:${ASSET_KEY} has no period_start`);
  });

  it("holds a gated flow whose source gave no contributions", () => {
    const gated = { ...metric, rule: { ...metric.rule, min_contributors: "2" } };
    const value = {
      metric_key: FLOW,
      cutoff: "2027-03-06T00:00:00Z",
      period_start: "2027-03-05T00:00:00Z",
      value: "7",
      input_hashes: [],
    };
    expect(
      decideMetric({ ...base, metric: gated, value, previous: null }).decision.outcomes,
    ).toEqual(["rule_input_missing", "absent"]);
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

  it("needs series_start on a flow", async () => {
    const file = widgets();
    delete (file.metrics as Record<string, unknown>[])[1]?.series_start;
    const env = makeEnv(parseMethodology(JSON.stringify(file)));
    await expect(runSnapshot(env.ctx, "2027-03-02T00:00:00Z")).rejects.toThrow(/series_start/);
  });

  it("refuses never_decrease, a holdout and max_share on a flow", () => {
    const rule = (part: Rule) => (f: Record<string, unknown>) => {
      f.rule = { ...OFF, ...part };
    };
    expect(flowWith(rule({ never_decrease: true }))[0]).toBe(
      `${FLOW}: never_decrease is for points and must be left out on a flow`,
    );
    expect(flowWith(rule({ max_share: "0.3" }))[0]).toBe(
      `${FLOW}: max_share is for points and must be left out on a flow`,
    );
    expect(
      flowWith(
        rule({
          large_change_holdout: {
            steps: [{ at_least: "0", threshold: "5" }],
            exempt: [],
          },
        }),
      )[0],
    ).toBe(`${FLOW}: large_change_holdout is for points and must be left out on a flow`);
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
      x.key === "equity-aggregate/shares_issued" ? { ...x, unit: "count" } : x,
    );
    expect(checkMethodology({ ...m, metrics: issued })).toEqual([
      "equity-aggregate/shares_issued: unit count is not the profile's shares (equity-aggregate/0.1)",
    ]);
    const holders = m.metrics.map((x) =>
      x.key === "equity-aggregate/holders_count"
        ? {
            ...x,
            kind: "flow",
            series_start: "2026-12-31T00:00:00Z",
            rule: {},
          }
        : x,
    );
    expect(checkMethodology({ ...m, metrics: holders })).toEqual([
      "equity-aggregate/holders_count: kind flow is not the profile's point (equity-aggregate/0.1)",
    ]);
  });
});

describe("withdrawing a value", () => {
  const D2 = "2027-03-02T00:00:00Z";
  const D3 = "2027-03-03T00:00:00Z";
  const D4 = "2027-03-04T00:00:00Z";
  const D5 = "2027-03-05T00:00:00Z";
  const itemOf = (env: Env, metric: string, asOf: string, revision = 1) =>
    env.store
      .list(FEED)
      .find((s) => s.key.as_of === asOf && s.key.revision === revision)
      ?.sign?.items.find((i) => i.metric === metric);
  const withdraw = (env: Env, asOf: string, names: string[], revision?: number) => {
    env.clock.advance(1_000);
    return runCorrection(env.ctx, asOf, names, {
      withdraw: true,
      ...(revision === undefined ? {} : { revision }),
    });
  };
  const seriesErrors = (env: Env, methodologies = [env.ctx.methodology]) => {
    const archives = new Map<string, SeriesSnapshot[]>();
    for (const s of env.store.list(FEED))
      if (s.sign)
        archives.set(s.key.as_of, [
          ...(archives.get(s.key.as_of) ?? []),
          { revision: String(s.key.revision), items: s.sign.items },
        ]);
    return seriesProblems({
      archives,
      asOfs: [...archives.keys()],
      methodology: (_url, hash) => methodologies.find((m) => methodologyHash(m) === hash) ?? null,
    }).errors;
  };

  it("publishes an item that replaces the value and gives none, asking no source", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, D2, D3);
    env.requests.length = 0;
    env.ctx.adapters.sources = {};
    const { status, key } = await withdraw(env, D3, [POINT, FLOW]);
    expect([status, key.revision]).toEqual(["published", 2]);
    expect(env.requests).toEqual([]);
    for (const metric of [POINT, FLOW]) {
      const was = must(itemOf(env, metric, D3));
      const item = must(itemOf(env, metric, D3, 2));
      expect(item.withdrawn).toBe(true);
      expect(item).not.toHaveProperty("value");
      expect(item.replaces).toBe(was.item_id);
      expect(item.release.value_as_of).toBe(was.release.value_as_of);
      expect(periodOf(item)).toBe(periodOf(was));
      expect(validateDocument("servedItem", item)).toEqual([]);
    }
    expect(seriesErrors(env)).toEqual([]);
  });

  it("is not undone by a later snapshot; the flow keeps the gap", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, D2, D3);
    await withdraw(env, D3, [POINT, FLOW]);
    // Same day again, seen from the next one: nothing new up to the withdrawn instant.
    await runDays(env, D4, D5);
    expect(
      flowItems(env)
        .filter((i) => i.value !== undefined)
        .map(periodOf),
    ).toEqual([
      "2027-03-01/2027-03-02",
      "2027-03-02/2027-03-03",
      "2027-03-03/2027-03-04",
      "2027-03-04/2027-03-05",
    ]);
    expect(seriesErrors(env)).toEqual([]);
  });

  it("makes a snapshot with nothing due repeat the release before the withdrawn one", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: { every: "P1D", from: "2027-03-01T00:00:00Z" } }),
    );
    await runDays(env, D2, D3);
    await withdraw(env, D3, [FLOW]);
    env.clock.set("2027-03-03T12:01:00Z");
    await runSnapshot(env.ctx, "2027-03-03T12:00:00Z");
    const held = must(itemOf(env, FLOW, "2027-03-03T12:00:00Z"));
    expect(periodOf(held)).toBe("2027-03-01/2027-03-02");
    const { value_as_of, released_at } = must(itemOf(env, FLOW, D2)).release;
    expect(held.release).toMatchObject({ value_as_of, released_at });
    expect(seriesErrors(env)).toEqual([]);
  });

  it("holds nothing when the only release is withdrawn", async () => {
    const env = makeEnv(
      methodologyOf({ schedule: { every: "P1D", from: "2027-03-01T00:00:00Z" } }),
    );
    await runDays(env, D2, D2);
    await withdraw(env, D2, [FLOW]);
    env.clock.set("2027-03-02T12:01:00Z");
    await runSnapshot(env.ctx, "2027-03-02T12:00:00Z");
    expect(itemOf(env, FLOW, "2027-03-02T12:00:00Z")).toBeUndefined();
    expect(itemOf(env, POINT, "2027-03-02T12:00:00Z")?.value).toBe("500");
    // The next period starts after the withdrawn one.
    await runDays(env, D3, D3);
    expect(periodOf(itemOf(env, FLOW, D3))).toBe("2027-03-02/2027-03-03");
    expect(seriesErrors(env)).toEqual([]);
  });

  it("gives the value again only through another correction, of the same period", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, D2, D3);
    await withdraw(env, D3, [FLOW]);
    env.amounts.set("2027-03-02", "12");
    env.clock.advance(1_000);
    const { key } = await runCorrection(env.ctx, D3, [FLOW]);
    expect(key.revision).toBe(3);
    const again = must(itemOf(env, FLOW, D3, 3));
    expect([again.value, periodOf(again), again.replaces]).toEqual([
      "12",
      "2027-03-02/2027-03-03",
      itemOf(env, FLOW, D3, 2)?.item_id,
    ]);
    await runDays(env, D4, D4);
    expect(periodOf(itemOf(env, FLOW, D4))).toBe("2027-03-03/2027-03-04");
    expect(seriesErrors(env)).toEqual([]);
  });

  it("withdraws a frozen metric, which no correction can recompute", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, D2, D2);
    const before = env.ctx.methodology;
    env.ctx.methodology = methodologyOf({ freeze: true }, { name: "widgets-0.2" });
    env.clock.advance(1_000);
    await expect(runCorrection(env.ctx, D2, [FLOW])).rejects.toThrow(/is frozen/);
    expect((await withdraw(env, D2, [FLOW])).status).toBe("published");
    await runDays(env, D3, D3);
    expect(itemOf(env, FLOW, D3)).toBeUndefined();
    expect(seriesErrors(env, [before, env.ctx.methodology])).toEqual([]);
  });

  it("refuses what the snapshot did not release, and what is withdrawn already", async () => {
    const weekly = { schedule: { every: "P7D", from: "2027-03-02T00:00:00Z" } } as const;
    const env = makeEnv(methodologyOf(weekly));
    await runDays(env, D2, D3);
    await expect(withdraw(env, D3, [FLOW])).rejects.toThrow(
      /its item repeats an earlier release; correct the snapshot that released it/,
    );
    const other = makeEnv(methodologyOf());
    await runDays(other, D2, D2);
    await withdraw(other, D2, [FLOW]);
    await expect(withdraw(other, D2, [FLOW])).rejects.toThrow(/is withdrawn already/);
  });

  it("is finished as what it was begun as", async () => {
    const env = makeEnv(methodologyOf());
    await runDays(env, D2, D2);
    const { ledger } = env.ctx.adapters;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: () => Promise.reject(new Error("the participant is down")),
    });
    await expect(withdraw(env, D2, [FLOW])).rejects.toThrow("the participant is down");
    env.ctx.adapters.ledger = ledger;
    await expect(runCorrection(env.ctx, D2, [FLOW])).rejects.toThrow(/withdraws them; resume it/);
    expect((await withdraw(env, D2, [FLOW], 2)).status).toBe("published");
    expect((await withdraw(env, D2, [FLOW], 2)).status).toBe("exists");
    await expect(runCorrection(env.ctx, D2, [FLOW], { revision: 2 })).rejects.toThrow(
      /withdraws them/,
    );
  });
});
