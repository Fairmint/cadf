/** SPEC.md 13: a later version of the same major adds members, and this one reads past them. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { followFeed } from "../src/consumer/index.js";
import { canonicalize } from "../src/core/index.js";
import { MethodologyError, parseMethodology } from "../src/publisher/index.js";
import { nodeFiles } from "../src/service/files.js";
import { profilesWith } from "../src/service/start-checks.js";
import { methodologyErrors } from "../src/validate/checks.js";
import { parseProfile, validateFeed } from "../src/validate/index.js";
import { cadf } from "./cli/run.js";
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
} from "./fixtures/feed-server.js";
import { EXAMPLE, fetchAt, testService } from "./helpers/service.js";

let server: FixtureServer;
beforeAll(async () => {
  server = await startFixtureServer();
});
afterAll(() => server.close());

const count = (day: number, more?: Record<string, unknown>): SnapshotSpec => ({
  asOf: `2027-01-0${day}T00:00:00Z`,
  values: [
    { metric: "example.com/registers_count", value: String(day), ...(more ? { more } : {}) },
  ],
});

/** `fetch` of the served feed, with its discovery document as a later version's publisher would write it. */
const later =
  (specVersion: string): typeof globalThis.fetch =>
  async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).endsWith("/.well-known/canton-asset-feed.json")) return response;
    const document = (await response.json()) as {
      spec_version: string;
      feeds: { colour?: string }[];
    };
    document.spec_version = specVersion;
    must(document.feeds[0]).colour = "blue";
    return Response.json(document, { headers: response.headers });
  };

async function serve(specs: readonly SnapshotSpec[]) {
  const m = fixtureMethodology();
  const built = [];
  for (const spec of specs) built.push(await buildSnapshot(server.base, m, spec));
  server.model = {
    discovery: await discoveryFor(server.base, m, [keyA]),
    methodologies: new Map([[`/methodology/${m.name}`, canonicalize(m)]]),
    ...logOver(built),
    pageSize: 10,
  };
}

describe("a feed that moves to a later version", () => {
  it("goes on: its new members are ignored, and still signed", async () => {
    await serve([count(2), count(3, { confidence: { low: "2" } })]);
    const fetch = later("0.12");

    const feed = followFeed(server.base, { fetch });
    expect(await feed.sync()).toMatchObject({ ok: true, complete: true, seriesProblems: [] });
    expect(feed.items().map((i) => i.value)).toEqual(["2", "3"]);

    const report = await validateFeed({ baseUrl: server.base, since: "start", fetch });
    expect(report.ok).toBe(true);
    const warnings = report.findings.filter((f) => f.status === "warn").map((f) => f.message);
    expect(warnings).toEqual([
      expect.stringMatching(/colour: not in spec_version 0\.6, and ignored/),
      expect.stringMatching(/confidence: not in spec_version 0\.6/),
    ]);

    // The signature covers a member this version cannot read.
    const item = must(must(server.model?.snapshots[1]).items[0]);
    Object.assign(item, { confidence: { low: "1" } });
    expect((await validateFeed({ baseUrl: server.base, since: "start" })).ok).toBe(false);
  });

  it("may add a member to the asset of its items", async () => {
    await serve([count(2)]);
    const served = must(must(must(server.model).snapshots[0]).items[0]);
    const methodology = fixtureMethodology();
    const added = { ...served, asset: { ...served.asset, colour: "x" } };
    expect(methodologyErrors(added, methodology)).toEqual([]);
    expect(
      methodologyErrors({ ...served, asset: { ...served.asset, name: "Other" } }, methodology),
    ).toEqual(["asset differs from the methodology's"]);
  });

  it("may add a member to a profile; in the publisher's own file it is a mistake", () => {
    const file = "spec/profiles/equity-aggregate/profile.json";
    const profile = JSON.parse(readFileSync(file, "utf8"));
    const metrics = [{ ...profile.metrics[0], key: "later/count", dimension: {} }];
    const text = JSON.stringify({ ...profile, profile: "later", metrics });
    expect(parseProfile(text).profile).toBe("later");
    const ops = { ...nodeFiles, read: () => new TextEncoder().encode(text) };
    expect(() => profilesWith(ops, ["later.json"])).toThrow(/dimension.*not a member of a profile/);
  });

  it("is refused when the major changes", async () => {
    await serve([count(2)]);
    const fetch = later("1.0");
    await expect(followFeed(server.base, { fetch }).sync()).rejects.toThrow(
      /reads 0\.5 and the later/,
    );
    const { ok, findings } = await validateFeed({ baseUrl: server.base, fetch });
    expect(ok).toBe(false);
    expect(findings.map((f) => f.message)).toEqual([
      "spec_version 1.0; this validator reads 0.5 and the later versions of the same major",
    ]);
  });
});

it("an archive says only what a reader cannot work out: log_proof is optional", async () => {
  await serve([count(2), count(3)]);
  const bare: typeof globalThis.fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).includes("/archive/")) return response;
    const archive = (await response.json()) as { snapshots: { log_proof?: unknown }[] };
    for (const snapshot of archive.snapshots) delete snapshot.log_proof;
    return Response.json(archive, { headers: response.headers });
  };
  const report = await validateFeed({ baseUrl: server.base, since: "start", fetch: bare });
  expect(report.findings.filter((f) => f.status === "fail" || f.status === "warn")).toEqual([]);
  const feed = followFeed(server.base, { fetch: bare });
  expect(await feed.sync()).toMatchObject({ ok: true, blocked: [] });
  expect(feed.items()).toHaveLength(2);
});

it("a snapshot published after a later one is a warning", async () => {
  await serve([count(3), { ...count(2), recordTime: "2027-01-03T00:40:00Z" }]);
  const report = await validateFeed({ baseUrl: server.base, since: "start" });
  expect(report.ok).toBe(true);
  expect(report.findings.filter((f) => f.status === "warn").map((f) => f.message)).toEqual([
    "the snapshot of 2027-01-02T00:00:00Z was published after a later one",
  ]);
});

it("a publisher's own methodology has no unknown member: it is a mistake", () => {
  const typo = { ...fixtureMethodology(), freeze_tag: ["a"] };
  expect(() => parseMethodology(JSON.stringify(typo))).toThrow(MethodologyError);
  expect(() => parseMethodology(JSON.stringify(typo))).toThrow(/freeze_tag is not a member/);
});

it("a feed moves from 0.5 to 0.6 in place: same id and log, and its 0.5 values can be corrected", async () => {
  const s = testService();
  const methodology = (name: string, spec_version: string) => {
    const file = join(s.dir, `${name}.json`);
    const example = JSON.parse(readFileSync(join(EXAMPLE, "methodology.json"), "utf8"));
    writeFileSync(file, JSON.stringify({ ...example, name, spec_version }));
    s.config.methodologyFile = file;
  };
  try {
    methodology("coffee-0.1", "0.5");
    let running = await s.start();
    await running.sweep();
    const fetch: typeof globalThis.fetch = (input, init) => fetchAt(running.url)(input, init);
    const feed = followFeed("http://feed.test", { fetch });
    await feed.sync();
    await s.stop();

    methodology("coffee-0.2", "0.6");
    running = await s.start();
    const [first, second] = ["2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"] as const;
    const series = "example-warehouse/stock:grade=premium";
    for (const [asOf, withdraw] of [
      [first, false],
      [second, true],
    ] as const) {
      s.clock.advance(1_000);
      const who = ["--reason", "test", "--author", "ops@example.com"];
      const argv = [asOf, "--series", series, ...(withdraw ? ["--withdraw"] : []), ...who];
      const { code } = await cadf(["correct", ...argv, "--state-dir", s.config.stateDir]);
      expect(code).toBe(0);
      expect((await running.sweep())?.correction).toMatchObject({ status: "done", revision: 2 });
    }
    s.clock.set("2026-12-05T00:30:00Z");
    expect((await running.sweep())?.snapshots).toHaveLength(1);

    // A reader that knew the feed goes on from what it saved.
    const next = followFeed("http://feed.test", { fetch, state: feed.toJSON() });
    expect(await next.sync()).toMatchObject({ ok: true, blocked: [], rejected: 0 });
    const versions = s.ledger.declarations.map((d) => d.args.spec_version);
    expect(versions).toEqual(["0.5", "0.5", "0.5", "0.6", "0.6", "0.6"]);
    const profiles = [parseProfile(readFileSync(join(EXAMPLE, "profile.json"), "utf8"))];
    const report = await validateFeed({ baseUrl: "http://feed.test", fetch, profiles });
    expect(report.findings.filter((f) => ["fail", "warn"].includes(f.status))).toEqual([]);
  } finally {
    await s.stop();
  }
});
