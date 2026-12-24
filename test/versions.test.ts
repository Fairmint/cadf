/** SPEC.md 13: a later version of the same major adds members, and this one reads past them. */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { followFeed } from "../src/consumer/index.js";
import { canonicalize } from "../src/core/index.js";
import { MethodologyError, parseMethodology } from "../src/publisher/index.js";
import { nodeFiles } from "../src/service/files.js";
import { profilesWith } from "../src/service/start-checks.js";
import { methodologyErrors } from "../src/validate/checks.js";
import { parseProfile, validateFeed } from "../src/validate/index.js";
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
      expect.stringMatching(/colour: not in spec_version 0\.5, and ignored/),
      expect.stringMatching(/confidence: not in spec_version 0\.5/),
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
