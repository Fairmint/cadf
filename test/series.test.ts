/**
 * The series checks S1 to S7 (VERIFY "Check the series"): silent on what the
 * publisher itself makes, whatever its interval, rules and corrections, and on
 * what a reader has not read. The exact text of each is in `vectors/series.json`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalize, ed25519SeedSigner, sha256Hex, utf8 } from "../src/core/index.js";
import type { CadfItem } from "../src/core/types.js";
import {
  cutoffIso,
  errorContext,
  type FixtureValue,
  fixtureSource,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type MetricSource,
  type PublisherContext,
  parseMethodology,
  runCorrection,
  runSnapshot,
} from "../src/publisher/index.js";
import { addDuration, addSeconds, valueInstant } from "../src/rules/index.js";
import {
  bundledProfiles,
  checkItemProfile,
  type SeriesSnapshot,
  seriesProblems,
  validateFeed,
} from "../src/validate/index.js";
import {
  buildSnapshot,
  discoveryFor,
  type FixtureServer,
  fixtureMethodology,
  keyA,
  logOver,
  type SnapshotSpec,
  startFixtureServer,
} from "./fixtures/feed-server.js";
import { addDays } from "./helpers/time.js";

type Rule = Methodology["metrics"][number]["rule"];

const FEED = "series";
const POINTS = ["a", "b", "c"].map((k) => `example.com/${k}_count`);
const FLOW = "example.com/d_count";
const KEYS = [...POINTS, FLOW];
const START = "2027-03-25T00:00:00Z";
/** How often the feeds publish. */
const INTERVALS = ["PT1H", "PT6H", "P1D"];

/** A repeatable stream of choices, so a failure names its seed. */
function chooser(seed: number) {
  let state = seed * 7919 + 13;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return {
    chance: (p: number) => next() < p,
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)] as T,
  };
}
type Chooser = ReturnType<typeof chooser>;

/** Any release rule, each part on or off. A flow takes no part that changes its value. */
function anyRule(c: Chooser, kind: "point" | "flow"): Rule {
  const steps = [
    { at_least: "0", threshold: "30" },
    { at_least: "200", threshold: "60" },
  ];
  const from = "2027-01-01T00:00:00Z";
  const level: Rule = {
    ...(c.chance(0.6) ? { round_down: c.pick(["10", "100"]) } : {}),
    ...(c.chance(0.4) ? { never_decrease: true } : {}),
    ...(c.chance(0.3)
      ? { large_change_holdout: { threshold_by: POINTS[0] as string, steps, exempt: ["public"] } }
      : {}),
    ...(c.chance(0.3) ? { max_share: "0.4" } : {}),
    ...(c.chance(0.3) ? { min_contributors: c.pick(["1", "3"]) } : {}),
  };
  return {
    ...(c.chance(0.5) ? { schedule: { every: c.pick(["PT6H", "P2D", "P1M"]), from } } : {}),
    ...(c.chance(0.4) ? { lag: c.pick(["PT1H", "P1D", "P3D"]) } : {}),
    ...(kind === "point" ? level : {}),
    ...(c.chance(0.15) ? { freeze: true } : {}),
  };
}

function anyMethodology(c: Chooser, version: number): Methodology {
  return parseMethodology(
    JSON.stringify({
      name: `series-0.${version}`,
      feed_id: FEED,
      spec_version: "0.5",
      description: "Metrics with any rule.",
      freeze_tags: [],
      metrics: KEYS.map((key) => ({
        key,
        kind: key === FLOW ? "flow" : "point",
        unit: "count",
        source_key: key === FLOW ? "sums" : "values",
        source_params: {},
        description: key,
        dimensions: {},
        asset: { id_scheme: "registry-scoped", id: "example:all", asset_class: "equity" },
        aggregation: "publisher",
        tags: [],
        ...(key === FLOW ? { series_start: START } : {}),
        rule: anyRule(c, key === FLOW ? "flow" : "point"),
      })),
    }),
  );
}

/** A flow source whose sums are the hours of the period, so every period has one value, or none yet. */
function sumsSource(corrected: ReadonlySet<string>, missing: ReadonlySet<string>): MetricSource {
  return {
    kinds: ["flow"],
    async compute(request) {
      if (request.kind !== "flow") throw new Error("not a flow");
      if (missing.has(cutoffIso(request.period.end))) return null;
      const [start, end] = [request.period.start, request.period.end].map((d) => d.toISOString());
      const hours = (request.period.end.getTime() - request.period.start.getTime()) / 3_600_000;
      return {
        metric_key: request.metric_key,
        cutoff: cutoffIso(request.period.end),
        period_start: cutoffIso(request.period.start),
        period_end: cutoffIso(request.period.end),
        value: String(hours + (corrected.has(end as string) ? 1 : 0)),
        input_hashes: [{ input: `sums:${start}/${end}`, sha256: sha256Hex(utf8(`${hours}`)) }],
      };
    },
  };
}

/**
 * A feed the publisher itself made: any interval, random rules that change with
 * the methodology, random contributors, snapshots made late, snapshots left
 * out, sources with nothing to give, and corrections of earlier snapshots.
 */
async function honestFeed(seed: number) {
  const c = chooser(seed);
  const interval = c.pick(INTERVALS);
  const clock = new ManualClock(START);
  const store = new MemoryStore();
  const methodologies = new Map<string, Methodology>();
  const url = (name: string) => `https://feed.example.test/methodology/${name}`;
  const values = new Map<string, FixtureValue | null>();
  const lookup = (key: string, asOf: string): FixtureValue | null => {
    const id = `${key}@${asOf}`;
    const known = values.get(id);
    if (known !== undefined) return known;
    const contributions = ["x", "y", "z"].map((contributor_id) => ({
      contributor_id,
      value: String(c.below(90)),
      disclosure: c.pick([null, null, "public" as const]),
    }));
    const value = String(contributions.reduce((sum, x) => sum + Number(x.value), 0));
    const made = c.chance(0.1) ? null : c.chance(0.1) ? { value } : { value, contributions };
    values.set(id, made);
    return made;
  };
  let salt = 0;
  let version = 0;
  const useNext = () => {
    const m = anyMethodology(c, version++);
    methodologies.set(url(m.name), m);
    return m;
  };
  const corrected = new Set<string>();
  const missing = new Set<string>();
  const ctx: PublisherContext = {
    methodology: useNext(),
    config: { network: "devnet", mode: "root", padToTreeSize: 0, methodologyUrl: url },
    adapters: {
      sources: { values: fixtureSource(lookup), sums: sumsSource(corrected, missing) },
      store,
      ledger: new MemoryLedger(clock),
      signer: ed25519SeedSigner("test-key-1", new Uint8Array(32).fill(7)),
      archive: new MemoryArchive(),
      clock,
      salt: () => sha256Hex(utf8(`salt-${seed}-${salt++}`)),
    },
  };
  const made: string[] = [];
  /** Corrects one series of an earlier snapshot, from new source data. */
  const correct = async () => {
    if (made.length === 0) return;
    clock.advance(c.below(2) * 60_000);
    const asOf = c.pick(made);
    const key = c.pick(KEYS);
    const item = store
      .list(FEED)
      .filter((s) => s.key.as_of === asOf)
      .flatMap((s) => s.decide?.items ?? [])
      .find((i) => i.metric === key);
    // One with no value then, held or left out, may have it now.
    const entry = ctx.methodology.metrics.find((m) => m.key === key);
    const due = entry && valueInstant(entry.rule ?? {}, asOf);
    for (const instant of [item?.release.value_as_of, due])
      if (instant) {
        values.delete(`${key}@${instant}`);
        missing.delete(instant);
      }
    if (item) corrected.add(new Date(item.release.value_as_of).toISOString());
    // A metric with no newer value has nothing to correct: the publisher refuses it.
    await runCorrection(ctx, asOf, [key]).then(
      () => undefined,
      (error) => {
        const { code } = errorContext(error);
        if (code !== "correction_refused" && code !== "correction_too_early") throw error;
      },
    );
  };
  let asOf = START;
  for (let i = 0; i < 24; i++) {
    asOf = addDuration(asOf, interval);
    // A publisher may skip any snapshot.
    if (c.chance(0.15)) continue;
    if (c.chance(0.2)) ctx.methodology = useNext();
    const sums = ctx.methodology.metrics.find((m) => m.key === FLOW)?.rule ?? {};
    const end = valueInstant(sums, asOf);
    if (end && c.chance(0.2)) missing.add(end);
    // A snapshot is sometimes made late, in the same second as the next.
    const due = addSeconds(asOf, 1800);
    if (clock.now().toISOString() < due) clock.set(due);
    await runSnapshot(ctx, asOf);
    made.push(asOf);
    if (c.chance(0.4)) await correct();
  }
  const archives = new Map<string, SeriesSnapshot[]>();
  for (const s of store.list(FEED)) {
    if (!s.decide || !s.anchor) continue;
    const snapshot = { revision: String(s.key.revision), items: s.decide.items };
    archives.set(s.key.as_of, [...(archives.get(s.key.as_of) ?? []), snapshot]);
  }
  return {
    archives,
    asOfs: [...archives.keys()].sort(),
    methodology: (u: string) => methodologies.get(u) ?? null,
  };
}

describe("series checks on what the publisher makes", () => {
  it("find nothing, whatever the interval, rules, corrections and methodology changes, and whatever was read", async () => {
    let corrections = 0;
    let versions = 0;
    let flows = 0;
    let late = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const feed = await honestFeed(seed);
      const items = [...feed.archives.values()].flat().flatMap((s) => s.items);
      corrections += [...feed.archives.values()].filter((s) => s.length > 1).length;
      flows += items.filter((i) => i.metric === FLOW).length;
      const instants = new Map(items.map((i) => [i.item_id, i.release.value_as_of]));
      late += items.filter(
        (i) =>
          i.item_id.endsWith(":r2") && instants.get(i.replaces ?? "") !== i.release.value_as_of,
      ).length;
      versions += feed.methodology("https://feed.example.test/methodology/series-0.1") ? 1 : 0;
      expect({ seed, found: seriesProblems(feed).errors }).toEqual({ seed, found: [] });
      // A reader that starts later, or that could not read some snapshots, is not misled either.
      const all = [...feed.archives];
      for (const some of [all.slice(5), all.filter((_, i) => i % 4 !== seed % 4)])
        expect({
          seed,
          found: seriesProblems({ ...feed, archives: new Map(some) }).errors,
        }).toEqual({ seed, found: [] });
    }
    // The feeds did have what could mislead the checks.
    expect(corrections).toBeGreaterThan(10);
    expect(versions).toBeGreaterThan(10);
    expect(flows).toBeGreaterThan(100);
    expect(late).toBeGreaterThan(10);
  });

  it("find a value changed in such a feed", async () => {
    const feed = await honestFeed(1);
    const [asOf, snapshots] = [...feed.archives].at(-1) as [string, SeriesSnapshot[]];
    const changed = snapshots.map((s) => ({
      ...s,
      items: s.items.map((i) => ({ ...i, value: "1234567.5" })),
    }));
    const archives = new Map(feed.archives).set(asOf, changed);
    expect(seriesProblems({ ...feed, archives }).errors).not.toEqual([]);
  });

  it("do not take minutes over a long history, or very many revisions of a snapshot", async () => {
    const feed = await honestFeed(1);
    const [snapshot] = [...feed.archives.values()].at(-1) as [SeriesSnapshot];
    const url = snapshot.items[0]?.evidence.methodology ?? "";
    const m = feed.methodology(url) as Methodology;
    const long = Array.from({ length: 12_000 }, (_, n): [string, SeriesSnapshot[]] => {
      const asOf = addSeconds("2020-01-01T00:00:00Z", n * 3600);
      const items = snapshot.items
        .filter((i) => i.period_start === undefined)
        .map((i) => ({
          ...i,
          item_id: i.item_id.replaceAll(/[0-9]{4}-.*$/g, asOf),
          as_of: asOf,
          value: "7.5",
          release: { ...i.release, value_as_of: addSeconds(asOf, -3600), released_at: asOf },
        }));
      return [asOf, [{ revision: "1", items }]];
    });
    const many: [string, SeriesSnapshot[]] = [
      "2030-01-01T00:00:00Z",
      Array.from({ length: 2000 }, (_, k) => ({ ...snapshot, revision: String(k + 1) })),
    ];
    const asOfs = [...long.map(([asOf]) => asOf), many[0]];
    // Half of it could not be read.
    const archives = new Map([...long.filter((_, i) => i % 2 === 0), many]);
    const started = performance.now();
    seriesProblems({ archives, asOfs, methodology: () => m });
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 60_000);
});

describe("series checks in a report", () => {
  let server: FixtureServer;
  beforeAll(async () => {
    server = await startFixtureServer();
  });
  afterAll(async () => {
    await server.close();
  });

  const METRIC = "example.com/registers_count";
  async function validate(values: string[], extra: Partial<SnapshotSpec["values"][number]> = {}) {
    const m = fixtureMethodology();
    const built = [];
    for (const [i, value] of values.entries()) {
      const asOf = addDays("2026-12-31T00:00:00Z", i);
      const own = i === values.length - 1 ? extra : {};
      built.push(
        await buildSnapshot(server.base, m, {
          asOf: asOf,
          values: [{ metric: METRIC, value, ...own }],
        }),
      );
    }
    server.model = {
      discovery: await discoveryFor(server.base, m, [keyA]),
      methodologies: new Map([[`/methodology/${m.name}`, canonicalize(m)]]),
      ...logOver(built),
      pageSize: 4,
    };
    return validateFeed({ baseUrl: server.base, since: "start" });
  }

  it("fail the report, under the later item", async () => {
    const r = await validate(["100", "3"]);
    expect(r.ok).toBe(false);
    expect(r.findings.filter((f) => f.check === "series")).toEqual([
      expect.objectContaining({
        status: "fail",
        subject: `example-equity:${METRIC}:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z`,
        message: "value 3 is below 100 before it, under never_decrease",
      }),
    ]);
  });

  it("say nothing about a conforming feed", async () => {
    const r = await validate(["100", "100", "104"]);
    expect(r.ok).toBe(true);
    expect(r.counts.series).toEqual({ pass: 1, fail: 0, warn: 0, skip: 0 });
  });
});

describe("item warnings", () => {
  const item = (over: Partial<CadfItem>) =>
    ({
      as_of: "2027-01-01T00:00:00Z",
      profile: "example/0.1",
      asset: { id_scheme: "registry-scoped", id: "example:all", asset_class: "equity" },
      dimensions: {},
      evidence: {},
      release: {
        value_as_of: "2027-01-01T00:00:00Z",
        released_at: "2027-01-01T00:31:00Z",
        next_release_not_before: "2027-01-02T00:00:00Z",
      },
      ...over,
    }) as CadfItem;

  it("name an isin or cusip id of another shape, and no other scheme's id", () => {
    const warned = (
      id_scheme: "isin" | "cusip" | "registry-scoped" | "cip0056-instrument",
      id: string,
    ) =>
      checkItemProfile(
        item({
          asset: { id_scheme, id, asset_class: "equity" },
          privacy: { aggregation: "publisher", suppression: "none" },
        }),
        bundledProfiles(),
      ).warnings.filter((w) => w.startsWith("asset id"));
    expect(warned("isin", "US0000000000")).toEqual([]);
    expect(warned("cusip", "000000000")).toEqual([]);
    expect(warned("isin", "us0000000000")).toEqual([
      "asset id us0000000000 is not an ISIN (12 characters, upper case)",
    ]);
    expect(warned("cusip", "0000000")).toEqual([
      "asset id 0000000 is not a CUSIP (9 characters, upper case)",
    ]);
    expect(warned("registry-scoped", "figi:BBG000000000")).toEqual([]);
    expect(warned("cip0056-instrument", "anything")).toEqual([]);
  });
});
