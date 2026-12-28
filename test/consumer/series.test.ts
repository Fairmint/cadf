/**
 * What a reader is told when the publisher's own items contradict each other
 * (`SyncResult.seriesProblems`): once, with nothing held back, and never for
 * what a correction or an unread snapshot explains.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FetchLike, type FollowState, followFeed } from "../../src/consumer/index.js";
import { canonicalize } from "../../src/core/index.js";
import { validateFeed } from "../../src/validate/index.js";
import { cadf } from "../cli/run.js";
import {
  buildSnapshot,
  discoveryFor,
  type FixtureServer,
  fixtureMethodology,
  keyA,
  logOver,
  must,
  type SnapshotSpec,
  startFixtureServer,
} from "../fixtures/feed-server.js";

const METRIC = "example.com/registers_count";
const SERIES = `example-equity:${METRIC}:registry-scoped/example%3Aall-registers:all`;
const day = (n: number) => `2027-01-0${n}T00:00:00Z`;
const releasedOn = (n: number) => `2027-01-0${n}T00:31:00Z`;

type Value = SnapshotSpec["values"][number];
const release = (n: number, value: string): SnapshotSpec => ({
  asOf: day(n),
  values: [{ metric: METRIC, value }],
});
/** The snapshot of day `n`, which repeats day `of`'s release. */
const hold = (n: number, of: number, value: string, more: Partial<Value> = {}): SnapshotSpec => ({
  asOf: day(n),
  recordTime: `2027-01-0${n}T00:31:10Z`,
  values: [{ metric: METRIC, value, valueAsOf: day(of), releasedAt: releasedOn(of), ...more }],
});

let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer();
});
afterAll(() => server.close());

async function serve(specs: readonly SnapshotSpec[], pageSize = 4) {
  const m = fixtureMethodology();
  const built: Awaited<ReturnType<typeof buildSnapshot>>[] = [];
  for (const spec of specs) {
    const first = built[specs.findIndex((s) => s.asOf === spec.asOf)];
    const supersedes = first?.snapshot.declaration.contract_id ?? null;
    built.push(await buildSnapshot(server.base, m, { ...spec, supersedes }));
  }
  server.model = {
    discovery: await discoveryFor(server.base, m, [keyA]),
    methodologies: new Map([[`/methodology/${m.name}`, canonicalize(m)]]),
    ...logOver(built),
    pageSize,
  };
}

/** Every sync until the pages are read, from `state`. */
async function read(state: FollowState | null = null, maxPages = 1000) {
  const feed = followFeed(server.base, { state, maxPages });
  const problems: string[] = [];
  for (;;) {
    const result = await feed.sync();
    expect(result.blocked).toEqual([]);
    expect(result.ok).toBe(true);
    problems.push(...result.seriesProblems);
    if (result.complete) return { feed, problems, result };
  }
}

const CHANGED = `${SERIES}:${day(2)}: repeats the release of ${SERIES}:${day(1)} with another value or period`;

describe("a released value that changed with no correction", () => {
  it("is named once, and both items stay in effect", async () => {
    await serve([release(1, "100"), hold(2, 1, "120"), release(3, "130")]);
    const { feed, problems } = await read();
    expect(problems).toEqual([CHANGED]);
    expect(feed.problems()).toEqual([`series: ${CHANGED}`]);
    expect(feed.items().map((i) => i.value)).toEqual(["100", "120", "130"]);

    const again = await read(feed.toJSON());
    expect(again.problems).toEqual([]);
    expect(again.feed.problems()).toEqual([]);
  });

  it("is named when the later item arrives, on a later sync or a later page", async () => {
    const all = [release(1, "100"), hold(2, 1, "120"), release(3, "130"), release(4, "140")];
    await serve(all.slice(0, 1));
    const first = await read();
    expect(first.problems).toEqual([]);
    await serve(all.slice(0, 2));
    const second = await read(first.feed.toJSON());
    expect(second.problems).toEqual([CHANGED]);
    await serve(all);
    expect((await read(second.feed.toJSON())).problems).toEqual([]);
    // One item a page, one page a sync.
    await serve(all, 1);
    expect((await read(null, 1)).problems).toEqual([CHANGED]);
  });

  it("is named when the item dates its release anew", async () => {
    await serve([release(1, "100"), hold(2, 1, "120", { releasedAt: releasedOn(2) })]);
    expect((await read()).problems).toEqual([
      expect.stringMatching(/restates .* with another released_at, and no correction does/),
    ]);
  });

  it("is named once the snapshot that hid it from view is read, on a later sync", async () => {
    // Anchored late, the second day comes last. Until it is read, it could hold the correction.
    const other = {
      ...release(2, "1"),
      values: [{ metric: "example.com/issuers_count", value: "1" }],
    };
    const restated = hold(3, 1, "120", { releasedAt: releasedOn(3) });
    await serve([release(1, "100"), restated, { ...other, recordTime: "2027-01-04T00:00:10Z" }], 2);
    const { problems, feed } = await read(null, 1);
    expect(problems).toEqual([expect.stringMatching(/restates .*, and no correction does/)]);
    expect((await read(feed.toJSON())).problems).toEqual([]);
  });

  it("is not named again when a correction of another metric joins its snapshot", async () => {
    const other = { metric: "example.com/issuers_count", value: "1" };
    const second = hold(2, 1, "120");
    const all = [release(1, "100"), { ...second, values: [...second.values, other] }];
    await serve(all);
    const first = await read();
    expect(first.problems).toEqual([CHANGED]);
    const releasedAt = "2027-01-02T12:00:00Z";
    const corrected: SnapshotSpec = {
      asOf: day(2),
      revision: 2,
      recordTime: "2027-01-02T12:00:10Z",
      values: [
        {
          ...other,
          value: "2",
          replaces: `${SERIES.replace(METRIC, other.metric)}:${day(2)}`,
          valueAsOf: day(2),
          releasedAt,
        },
      ],
    };
    await serve([...all, corrected]);
    expect((await read(first.feed.toJSON())).problems).toEqual([]);
  });

  describe("next to an item that fails its own checks", () => {
    /** Another metric, signed by the publisher with a `released_at` after its declaration. */
    const failing: Value = {
      metric: "example.com/issuers_count",
      value: "1",
      releasedAt: "2027-01-09T00:00:00Z",
    };
    const restated = hold(3, 1, "120", { releasedAt: releasedOn(3) });
    const RESTATED = `${SERIES}:${day(3)}: restates ${SERIES}:${day(1)} with another released_at, and no correction does`;

    it("is named, as cadf validate does", async () => {
      await serve([release(1, "100"), { asOf: day(2), values: [failing] }, restated]);
      const { feed, problems, result } = await read();
      expect(result.rejected).toBe(1);
      expect(problems).toEqual([RESTATED]);
      expect((await read(feed.toJSON())).problems).toEqual([]);
      const { findings } = await validateFeed({ baseUrl: server.base, since: "start" });
      const series = findings.filter((f) => f.check === "series" && f.status === "fail");
      expect(series.map((f) => `${f.subject}: ${f.message}`)).toEqual([RESTATED]);
    });

    it("is named in the same snapshot", async () => {
      const second = hold(2, 1, "120", { releasedAt: releasedOn(2) });
      await serve([release(1, "100"), { ...second, values: [...second.values, failing] }]);
      expect((await read()).problems).toEqual([
        expect.stringMatching(/^.*registers_count.* restates /),
      ]);
    });

    it("is named once that item is read, on a later sync", async () => {
      const late = { asOf: day(2), values: [failing], recordTime: "2027-01-04T00:00:10Z" };
      await serve([release(1, "100"), restated, late], 2);
      const { feed, problems } = await read(null, 1);
      expect(problems).toEqual([RESTATED]);
      expect((await read(feed.toJSON())).problems).toEqual([]);
    });

    it("is not named when the failing item is the correction that explains it", async () => {
      const correction: SnapshotSpec = {
        asOf: day(1),
        revision: 2,
        recordTime: "2027-01-02T12:00:10Z",
        values: [
          {
            metric: METRIC,
            value: "120",
            replaces: `${SERIES}:${day(1)}`,
            valueAsOf: day(1),
            releasedAt: "2027-01-02T13:00:00Z",
          },
        ],
      };
      const after = hold(3, 1, "120", { releasedAt: "2027-01-02T13:00:00Z" });
      await serve([release(1, "100"), correction, after]);
      const { problems, result } = await read();
      expect(result.rejected).toBe(1);
      expect(problems).toEqual([]);
    });

    it("is named when that item has the id of an earlier one", async () => {
      const more = { item_id: `${SERIES}:${day(1)}` };
      await serve([
        release(1, "100"),
        { ...restated, values: restated.values.map((v) => ({ ...v, more })) },
      ]);
      const { feed, problems, result } = await read();
      expect(result.rejected).toBe(1);
      expect(problems).toEqual([expect.stringMatching(/ with another released_at, /)]);
      expect((await read(feed.toJSON())).problems).toEqual([]);
    });

    it("is not named again for an altered copy of an item already read", async () => {
      await serve([release(1, "100"), restated]);
      const { feed, problems } = await read();
      expect(problems).toEqual([RESTATED]);
      const altered = { ...must(must(server.model).snapshots[1]?.items[0]), value: "121" };
      const fetch: FetchLike = async (url, init) => {
        const response = await globalThis.fetch(url, init);
        if (!url.includes("/feed.json")) return response;
        const page = JSON.parse(await response.text());
        const text = JSON.stringify({ ...page, items: [altered], next: "later" });
        return { status: 200, headers: { get: () => null }, text: async () => text };
      };
      const again = await followFeed(server.base, {
        state: { ...feed.toJSON(), etag: null } as FollowState,
        fetch,
      }).sync();
      expect(again.rejected).toBe(1);
      expect(again.seriesProblems).toEqual([]);
    });

    it("is named whatever signed copies are held that no snapshot commits to", async () => {
      await serve([release(1, "100"), restated]);
      const feed = followFeed(server.base);
      // Signed, and of a snapshot the log does not have.
      const { snapshot } = await buildSnapshot(server.base, fixtureMethodology(), release(2, "1"));
      feed.store.add(snapshot.items[0], { status: "rejected", signed: true });
      expect((await feed.sync()).seriesProblems).toEqual([RESTATED]);
    });
  });

  it("is named whatever a shared store holds of another feed", async () => {
    await serve([release(1, "100"), hold(2, 1, "120")]);
    const feed = followFeed(server.base);
    const theirs = [1, 2].map((n) => `other-feed:${METRIC}:registry-scoped/x:all:${day(n)}`);
    feed.store.compactedIds = () => theirs;
    expect((await feed.sync()).seriesProblems).toEqual([CHANGED]);
  });

  it("fails that run of cadf export, which writes both", async () => {
    await serve([release(1, "100"), hold(2, 1, "120")]);
    const { code, stdout, stderr } = await cadf(["export", server.base, "--format", "jsonl"]);
    expect(code).toBe(1);
    expect(stderr).toContain("changed: the publisher signed items that contradict each other");
    expect(stderr).toContain(CHANGED);
    expect(stdout.trim().split("\n")).toHaveLength(2);
  });
});

describe("nothing is named", () => {
  const corrected: SnapshotSpec = {
    asOf: day(1),
    revision: 2,
    recordTime: "2027-01-02T12:00:10Z",
    values: [
      {
        metric: METRIC,
        value: "120",
        replaces: `${SERIES}:${day(1)}`,
        valueAsOf: day(1),
        releasedAt: "2027-01-02T12:00:00Z",
      },
    ],
  };
  /** Day `n` repeats the corrected release. */
  const later = (n: number) => hold(n, 1, "120", { releasedAt: "2027-01-02T12:00:00Z" });

  it("when a correction changed the value", async () => {
    await serve([release(1, "100"), hold(2, 1, "100"), corrected, later(3)]);
    const { problems, feed } = await read();
    expect(problems).toEqual([]);
    expect(feed.latest().map((i) => i.value)).toEqual(["120"]);
  });

  it("when the items that would explain it were dropped by compact", async () => {
    const all = [release(1, "100"), hold(2, 1, "100"), corrected, later(3), later(4), later(5)];
    await serve(all);
    const { feed } = await read();
    feed.store.compact({ keepDays: 1 });
    expect(feed.store.compactedIds().length).toBeGreaterThan(0);
    await serve([...all, later(6)]);
    expect((await read(feed.toJSON())).problems).toEqual([]);
  });
});
