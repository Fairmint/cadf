/**
 * The point checks P1 to P6 (VERIFY "Check the release rules"): silent on
 * what the publisher itself produces, whatever its rules do, and warnings,
 * never failures, on a feed that breaks one. The exact text of each is in
 * `vectors/points.json`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalize, ed25519SeedSigner, sha256Hex, utf8 } from "../src/core/index.js";
import type { CadfItem } from "../src/core/types.js";
import {
  fixtureSource,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type PublisherContext,
  parseMethodology,
  runCorrection,
  runSnapshot,
} from "../src/publisher/index.js";
import { addDays } from "../src/rules/dates.js";
import {
  bundledProfiles,
  checkItemProfile,
  pointSeriesWarnings,
  releaseProblems,
  type SeriesSnapshot,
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

type Rule = Methodology["metrics"][number]["rule"];

const FEED = "points";
const KEYS = ["a", "b", "c"].map((k) => `example.com/${k}_count`);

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

/** Any rule the methodology schema allows on a point, each part on or off. */
function anyRule(c: Chooser): Rule {
  const steps = [
    { at_least: "0", threshold: "30" },
    { at_least: "200", threshold: "60" },
  ];
  return {
    schedule: c.pick(["daily", "daily", "quarter_start"]),
    lag_days: c.pick(["0", "0", "1", "3"]),
    round_down: c.pick([null, "10", "100"]),
    never_decrease: c.chance(0.4),
    large_change_holdout: c.chance(0.3)
      ? { threshold_by: KEYS[0] as string, steps, exempt: c.pick([[], ["public"]]) }
      : null,
    max_share: c.chance(0.3) ? "0.4" : null,
    min_contributors: c.chance(0.3) ? c.pick(["1", "3"]) : null,
    freeze: c.chance(0.15),
  };
}

function anyMethodology(c: Chooser, version: number): Methodology {
  return parseMethodology(
    JSON.stringify({
      cadf_methodology: "0.2",
      name: `points-0.${version}`,
      feed_id: FEED,
      spec_version: "0.3",
      description: "Points with one of each rule.",
      asset: { id_scheme: "registry-scoped", id: "example:all", asset_class: "equity" },
      freeze_tags: [],
      metrics: KEYS.map((key) => ({
        key,
        kind: "point",
        unit: "count",
        profile: "equity/0.1",
        source_key: "values",
        source_params: {},
        description: key,
        dimensions: {},
        trust: "declared",
        aggregation: "publisher",
        tags: [],
        rule: anyRule(c),
      })),
    }),
  );
}

/**
 * A feed the publisher itself made over a quarter's end: random rules that
 * change with the methodology, random contributors, catch-up days, days whose
 * source gives no contributors, and corrections of earlier dates.
 */
async function honestFeed(seed: number) {
  const c = chooser(seed);
  const start = "2027-03-24";
  const clock = new ManualClock(`${start}T00:31:00Z`);
  const store = new MemoryStore();
  const methodologies = new Map<string, Methodology>();
  const url = (name: string) => `https://feed.example.test/methodology/${name}`;
  const values = new Map<string, { value: string; contributions?: never[] }>();
  const lookup = (key: string, date: string) => {
    const id = `${key}@${date}`;
    const contributions = ["x", "y", "z"].map((contributor_id) => ({
      contributor_id,
      value: String(c.below(90)),
      disclosure: c.pick([null, null, "public"]),
    }));
    const value = String(contributions.reduce((sum, x) => sum + Number(x.value), 0));
    if (!values.has(id))
      values.set(id, (c.chance(0.1) ? { value } : { value, contributions }) as never);
    return values.get(id);
  };
  let salt = 0;
  let version = 0;
  const useNext = () => {
    const m = anyMethodology(c, version++);
    methodologies.set(url(m.name), m);
    return m;
  };
  const ctx: PublisherContext = {
    methodology: useNext(),
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 0,
      methodologyUrl: url,
      feedStart: start,
    },
    adapters: {
      sources: { values: fixtureSource(lookup) },
      store,
      ledger: new MemoryLedger(clock),
      signer: ed25519SeedSigner("test-key-1", new Uint8Array(32).fill(7)),
      archive: new MemoryArchive(),
      clock,
      salt: () => sha256Hex(utf8(`salt-${seed}-${salt++}`)),
    },
  };
  const appendLog = store.appendLog.bind(store);
  /** Corrects one series of a date up to day `last`, from new source data. */
  const correct = async (last: number) => {
    clock.advance(c.below(2) * 60_000);
    const corrected = addDays(start, c.below(last + 1));
    const key = c.pick(KEYS);
    for (const lag of [0, 1, 3]) values.delete(`${key}@${addDays(corrected, -lag)}`);
    // A frozen, held or absent item has nothing to correct: the publisher refuses it.
    await runCorrection(ctx, corrected, [key]).catch(() => undefined);
  };
  for (let i = 0; i < 16; i++) {
    const date = addDays(start, i);
    if (c.chance(0.2)) ctx.methodology = useNext();
    // A day is sometimes made late, in the same second as the next.
    if (!c.chance(0.15)) clock.set(`${addDays(date, 1)}T00:31:00Z`);
    if (i > 0 && c.chance(0.15)) {
      // The day is decided, the store fails, and a correction is recorded before the day is.
      store.appendLog = () => Promise.reject(new Error("store unavailable"));
      await runSnapshot(ctx, date).catch(() => undefined);
      store.appendLog = appendLog;
      await correct(i - 1);
      clock.advance(60_000);
    }
    await runSnapshot(ctx, date);
    if (c.chance(0.4)) await correct(i);
  }
  const archives = new Map<string, SeriesSnapshot[]>();
  for (const s of store.list(FEED)) {
    if (!s.decide || !s.anchor) continue;
    const snapshot = {
      revision: String(s.key.revision),
      declaration: { record_time: s.anchor.record_time },
      items: s.decide.items,
    };
    archives.set(s.key.date, [...(archives.get(s.key.date) ?? []), snapshot]);
  }
  return {
    archives,
    snapshotDates: [...archives.keys()].sort(),
    methodology: (u: string) => methodologies.get(u) ?? null,
  };
}

describe("point checks on what the publisher makes", () => {
  it("find nothing, whatever the rules, corrections and methodology changes, and whatever was read", async () => {
    let corrections = 0;
    let versions = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const feed = await honestFeed(seed);
      corrections += [...feed.archives.values()].filter((s) => s.length > 1).length;
      versions += feed.methodology("https://feed.example.test/methodology/points-0.1") ? 1 : 0;
      expect({ seed, found: pointSeriesWarnings(feed) }).toEqual({ seed, found: [] });
      // A reader that starts later, or that could not read some dates, is not misled either.
      const all = [...feed.archives];
      for (const some of [all.slice(5), all.filter((_, i) => i % 4 !== seed % 4)])
        expect({
          seed,
          found: pointSeriesWarnings({ ...feed, archives: new Map(some) }),
        }).toEqual({ seed, found: [] });
    }
    // The feeds did have what could mislead the checks.
    expect(corrections).toBeGreaterThan(5);
    expect(versions).toBeGreaterThan(5);
  });

  it("find a value changed in such a feed", async () => {
    const feed = await honestFeed(1);
    const [date, snapshots] = [...feed.archives].at(-1) as [string, SeriesSnapshot[]];
    const changed = snapshots.map((s) => ({
      ...s,
      items: s.items.map((i) => ({ ...i, value: "1234567.5" })),
    }));
    const archives = new Map(feed.archives).set(date, changed);
    expect(pointSeriesWarnings({ ...feed, archives })).not.toEqual([]);
  });

  it("do not take minutes over dates with very many revisions", async () => {
    const feed = await honestFeed(1);
    // What a host can write into two archives: an honest feed has a few revisions of a date.
    const archives = new Map(
      [...feed.archives].slice(-2).map(([date, snapshots]) => {
        const [first] = snapshots as [SeriesSnapshot];
        const declaration = { record_time: "2030-01-01T00:00:00Z" };
        const again = Array.from({ length: 800 }, (_, k) => ({
          ...first,
          declaration,
          revision: String(k + 1),
        }));
        return [date, again];
      }),
    );
    const started = performance.now();
    pointSeriesWarnings({ ...feed, archives });
    expect(performance.now() - started).toBeLessThan(45_000);
  }, 300_000);

  it.each([
    ["when its start was not read", false],
    ["when a later batch corrected every date", true],
  ])(
    "do not walk a long history again for every item %s",
    async (_, corrected) => {
      const feed = await honestFeed(1);
      const [snapshot] = [...feed.archives.values()].at(-1) as [SeriesSnapshot];
      const url = snapshot.items[0]?.evidence.methodology ?? "";
      const m = feed.methodology(url) as Methodology;
      const metrics = m.metrics.map((entry) => ({
        ...entry,
        rule: { ...entry.rule, schedule: "daily" as const, lag_days: "1", freeze: false },
      }));
      // Under a lag, each item can be a release or a hold of one that was not read.
      const archives = new Map(
        Array.from({ length: corrected ? 4000 : 12_000 }, (_, d) => {
          const date = addDays("1990-01-01", d);
          const release = { value_as_of: addDays(date, -1), released_at: `${date}T00:00:00Z` };
          const items = snapshot.items.map((i) => ({
            ...i,
            release: { ...i.release, ...release },
          }));
          const declaration = { record_time: `${addDays(date, 1)}T00:00:00Z` };
          const later = { record_time: "2050-01-01T00:00:00Z" };
          const corrections = items.map((i) => ({
            ...i,
            release: { ...i.release, released_at: "2049-12-31T00:00:00Z" },
          }));
          return [
            date,
            [
              { revision: "1", declaration, items },
              ...(corrected ? [{ revision: "2", declaration: later, items: corrections }] : []),
            ],
          ];
        }),
      );
      const started = performance.now();
      pointSeriesWarnings({ archives, methodology: () => ({ ...m, metrics }) });
      expect(performance.now() - started).toBeLessThan(15_000);
    },
    300_000,
  );
});

describe("point checks in a report", () => {
  let server: FixtureServer;
  beforeAll(async () => {
    server = await startFixtureServer();
  });
  afterAll(async () => {
    await server.close();
  });

  const METRIC = "example.com/cap_tables_count";
  async function validate(values: string[], extra: Partial<SnapshotSpec["values"][number]> = {}) {
    const m = fixtureMethodology();
    const built = [];
    for (const [i, value] of values.entries()) {
      const date = addDays("2026-12-30", i);
      const own = i === values.length - 1 ? extra : {};
      built.push(
        await buildSnapshot(server.base, m, { date, values: [{ metric: METRIC, value, ...own }] }),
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

  it("are warnings: the report stays ok, and nothing passes in their name", async () => {
    const r = await validate(["100", "3"]);
    expect(r.ok).toBe(true);
    expect(r.counts.series).toEqual({ pass: 0, fail: 0, warn: 1, skip: 0 });
    expect(r.findings.filter((f) => f.status === "warn")).toEqual([
      expect.objectContaining({
        status: "warn",
        check: "series",
        subject: `example-equity:${METRIC}:all:2026-12-31`,
        message: `point ${METRIC} released 3 on 2026-12-31, below the 100 released before it, but its rule never decreases`,
      }),
    ]);
  });

  it("say nothing about a conforming feed", async () => {
    const r = await validate(["100", "100", "104"]);
    expect(r.ok).toBe(true);
    expect(r.counts.series).toEqual({ pass: 0, fail: 0, warn: 0, skip: 0 });
  });
});

describe("item warnings", () => {
  const item = (over: Partial<CadfItem>) =>
    ({
      as_of: "2026-12-31T23:59:59Z",
      profile: "example/0.1",
      asset: { id_scheme: "registry-scoped", id: "example:all", asset_class: "equity" },
      dimensions: {},
      evidence: {},
      release: {
        schedule: "daily",
        value_as_of: "2026-12-31",
        released_at: "2027-01-01T00:31:00Z",
        next_release_not_before: "2027-01-02",
      },
      ...over,
    }) as CadfItem;

  it("name an as_of that is not the end of its day", () => {
    expect(releaseProblems(item({}))).toEqual({ errors: [], warnings: [] });
    for (const as_of of ["2026-12-31T09:30:00Z", "2026-12-31T23:59:59.5Z"])
      expect(releaseProblems(item({ as_of }))).toEqual({
        errors: [],
        warnings: [`as_of ${as_of} is not the end of its day, 2026-12-31T23:59:59Z`],
      });
  });

  it("name an isin or cusip id of another shape, and no other scheme's id", () => {
    const warned = (
      id_scheme: "isin" | "cusip" | "registry-scoped" | "cip0056-instrument",
      id: string,
    ) =>
      checkItemProfile(
        item({
          asset: { id_scheme, id, asset_class: "equity" },
          privacy: { visibility: "public", aggregation: "publisher", suppression: "daily" },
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
