import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { operatorCommands } from "../../src/cli/operator.js";
import { followFeed } from "../../src/consumer/index.js";
import { seriesKeyOf } from "../../src/rules/index.js";
import { MemoryCorrectionQueue, MemoryFreezeStore } from "../../src/runtime/index.js";
import { waitingRequests } from "../../src/service/requests.js";
import { validateFeed } from "../../src/validate/index.js";
import { parseProfile } from "../../src/validate/profiles.js";
import { EXAMPLE, fetchAt, type TestService, testService } from "../helpers/service.js";
import { smallMethodology } from "../helpers/small-feed.js";
import { cadf as run } from "./run.js";

const services: TestService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
});
/** A service that published its three days. */
async function published() {
  const s = testService();
  services.push(s);
  const running = await s.start();
  await running.sweep();
  return { s, running, dir: s.config.stateDir };
}

const cadf = (name: string, argv: string[], env: Record<string, string> = {}) =>
  run([name, ...argv], undefined, env);

/** What a person types, and the series key it stands for. */
const PREMIUM = "example-warehouse/stock:grade=premium";
const PREMIUM_KEY = "example-warehouse/stock:registry-scoped/example%3Acoffee:grade=premium";
const person = ["--reason", "late scanner upload", "--author", "ops@example.com"];

it("every command says in its help what it takes and what its exit codes mean", () => {
  expect(operatorCommands.map((c) => c.name)).toEqual([
    "correct",
    "freeze",
    "unfreeze",
    "requests",
  ]);
  for (const c of operatorCommands) {
    expect(c.help).toMatch(new RegExp(`^usage: cadf ${c.name} `));
    expect(c.help).toContain("--state-dir <dir>");
    expect(c.help).toContain("Exit codes:");
  }
});

describe("cadf correct", () => {
  it("files a request that the next sweep publishes, and refuses another meanwhile", async () => {
    const { s, running, dir } = await published();
    s.clock.advance(1_000);
    const argv = ["2026-12-03T00:00:00Z", "--series", PREMIUM, ...person, "--state-dir", dir];
    const filed = await cadf("correct", argv);
    expect(filed).toMatchObject({ code: 0, stderr: "" });
    expect(filed.stdout).toMatch(/^filed \S+; the service takes it up at its next sweep/);
    expect(await cadf("correct", argv)).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/^refused: request \S+ for 2026-12-03T00:00:00Z still waits/),
    });
    expect((await running.sweep())?.correction).toMatchObject({ status: "done" });
    const shown = await cadf("requests", [], { CADF_STATE_DIR: dir });
    expect(shown.stdout).toMatch(
      /Corrections\n {2}\S+ {2}2026-12-03T00:00:00Z \S+ {2}done, revision 2 {2}\(ops@example.com: late scanner upload\)/,
    );
  });

  it.each([
    ["2026-12-10T00:00:00Z", PREMIUM, "there is no published snapshot of 2026-12-10T00:00:00Z"],
    ["2026-12-03T00:00:00Z", "example.com/none", "unknown series example.com/none"],
  ])("refuses %s %s", async (asOf, series, why) => {
    const { dir } = await published();
    const refused = await cadf("correct", [
      asOf,
      "--series",
      series,
      ...person,
      "--state-dir",
      dir,
    ]);
    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(refused.stderr).toContain(why);
    expect(waitingRequests(dir)).toEqual([]);
  });

  it("withdraws a value with --withdraw, and readers of the feed drop it", async () => {
    const { s, running, dir } = await published();
    const feed = followFeed("http://feed.test", { fetch: fetchAt(running.url) });
    await feed.sync();
    const read = (asOf: string) =>
      feed.store.items().find((i) => i.as_of === asOf && seriesKeyOf(i) === PREMIUM_KEY)?.value;
    const [second, third] = ["2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z"] as const;
    expect([read(second), read(third)]).toEqual([expect.any(String), expect.any(String)]);
    s.clock.advance(1_000);
    const argv = [third, "--series", PREMIUM, "--withdraw", ...person, "--state-dir", dir];
    expect(await cadf("correct", argv)).toMatchObject({ code: 0, stderr: "" });
    expect((await cadf("requests", [], { CADF_STATE_DIR: dir })).stdout).toContain(
      `withdraw ${third} `,
    );
    expect((await running.sweep())?.correction).toMatchObject({ status: "done", revision: 2 });
    expect((await cadf("requests", [], { CADF_STATE_DIR: dir })).stdout).toContain("(withdraw)");
    await feed.sync();
    expect([read(second), read(third)]).toEqual([expect.any(String), undefined]);
    const report = await validateFeed({
      baseUrl: "http://feed.test",
      fetch: fetchAt(running.url),
      profiles: [parseProfile(readFileSync(join(EXAMPLE, "profile.json"), "utf8"))],
    });
    expect(report.findings.filter((f) => ["fail", "warn"].includes(f.status))).toEqual([]);
  });

  it("takes a date for its midnight, and refuses what is no time", async () => {
    const { dir } = await published();
    const rest = ["--series", PREMIUM, ...person, "--state-dir", dir];
    expect(await cadf("correct", ["2026-12-03", ...rest])).toMatchObject({ code: 0 });
    expect(waitingRequests(dir)).toHaveLength(1);
    const refused = await cadf("correct", ["12-02", ...rest]);
    expect(refused).toMatchObject({ code: 2, stderr: expect.stringContaining("nor a date") });
  });

  it("needs an as_of, a series, a reason, an author and a service's directory", async () => {
    const { dir } = await published();
    const all = ["2026-12-03T00:00:00Z", "--series", PREMIUM, ...person, "--state-dir", dir];
    for (const without of ["2026-12-03T00:00:00Z", "--series", "--reason", "--author"]) {
      const at = all.indexOf(without);
      const argv = all.filter(
        (_, n) => n !== at && (without === "2026-12-03T00:00:00Z" || n !== at + 1),
      );
      expect((await cadf("correct", argv)).code, without).toBe(2);
    }
    expect(
      (
        await cadf(
          "correct",
          all.map((a) => (a === "late scanner upload" ? " " : a)),
        )
      ).code,
    ).toBe(2);
    const empty = mkdtempSync(join(tmpdir(), "cadf-empty-"));
    const nowhere = await cadf("correct", [...all.slice(0, -1), empty]);
    expect(nowhere.code).toBe(2);
    expect(nowhere.stderr).toContain("service.json does not exist");
    expect(nowhere.stderr).toContain("run cadf correct --help");
  });
});

describe("cadf freeze and cadf unfreeze", () => {
  it("hold and release a series through the running service", async () => {
    const { running, dir } = await published();
    const env = { CADF_STATE_DIR: dir };
    expect(await cadf("unfreeze", [PREMIUM, ...person], env)).toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`no operator freeze holds series ${PREMIUM_KEY}`),
    });
    expect((await cadf("freeze", [PREMIUM, ...person], env)).code).toBe(0);
    expect((await cadf("requests", [], env)).stdout).toContain(`freeze ${PREMIUM_KEY}`);
    await running.sweep();
    const held = (await cadf("requests", [], env)).stdout;
    expect(held).toMatch(/Operator freezes in force\n {2}series example-warehouse\/stock/);
    expect(held).toMatch(
      /Series held\n {2}example-warehouse\/stock:registry-scoped\/example%3Acoffee:grade=premium/,
    );
    expect((await cadf("unfreeze", [PREMIUM, ...person], env)).code).toBe(0);
    await running.sweep();
    const listing = JSON.parse((await cadf("requests", ["--json"], env)).stdout);
    expect(listing.freezes.in_force).toEqual([]);
    expect(listing.freezes.history).toHaveLength(2);
    expect(listing.freezes.history[0]).toMatchObject({
      frozen: true,
      changed_by: "ops@example.com",
    });
  });

  it("refuse a target the methodology does not have, and two targets", async () => {
    const { dir } = await published();
    const env = { CADF_STATE_DIR: dir };
    expect((await cadf("freeze", ["--tag", "none", ...person], env)).code).toBe(1);
    expect((await cadf("freeze", [PREMIUM, "--tag", "none", ...person], env)).code).toBe(2);
    expect((await cadf("freeze", person, env)).code).toBe(2);
    expect(waitingRequests(dir)).toEqual([]);
  });
});

it("refuses what a service's host keeps itself", async () => {
  const s = testService();
  services.push(s);
  await s.start({
    corrections: new MemoryCorrectionQueue(smallMethodology()),
    freezes: new MemoryFreezeStore(),
  });
  const env = { CADF_STATE_DIR: s.config.stateDir };
  const correct = await cadf(
    "correct",
    ["2026-12-03T00:00:00Z", "--series", PREMIUM, ...person],
    env,
  );
  expect(correct).toMatchObject({ code: 1, stderr: expect.stringContaining("host keeps") });
  const freeze = await cadf("freeze", [PREMIUM, ...person], env);
  expect(freeze).toMatchObject({ code: 1, stderr: expect.stringContaining("host keeps") });
});

it("cadf requests shows what was not taken up, and why", async () => {
  const { s, running, dir } = await published();
  writeFileSync(join(dir, "requests", "by-hand.json"), "{}");
  const typo = { kind: "correct", date: "2026-12-03T00:00:00Z", series: PREMIUM };
  const why = { feed_id: "coffee", reason: "r", author: "ops", created_at: "now" };
  writeFileSync(join(dir, "requests", "typo.json"), JSON.stringify({ ...typo, ...why }));
  await running.sweep();
  const { code, stdout } = await cadf("requests", ["--state-dir", dir]);
  expect(code).toBe(0);
  expect(stdout).toContain("by-hand  not a request\n    refused: the request has no feedId");
  expect(stdout).toContain("typo  correct\n    refused: the correction has no as_of or no series");
  expect(stdout).toContain("Waiting for the next sweep: none");
  expect(s.log.lines.some((l) => l.message === "cadf operator request refused")).toBe(true);
});

describe("a state directory that cannot be used", () => {
  it("is named, with why, when a request cannot be written", async () => {
    const { dir } = await published();
    const env = { CADF_STATE_DIR: dir };
    // A file in the directory's place stops every user, root included.
    rmSync(join(dir, "requests"), { recursive: true });
    writeFileSync(join(dir, "requests"), "");
    const refused = await cadf("freeze", [PREMIUM, ...person], env);
    expect(refused).toMatchObject({ code: 2, stdout: "" });
    expect(refused.stderr).toMatch(/^the request was not filed: .*requests/);
    expect(refused.stderr).toContain(dir);
    expect(refused.stderr).not.toContain("\n    at ");
  });

  it("is named, with why, when its files cannot be read", async () => {
    const { dir } = await published();
    const env = { CADF_STATE_DIR: dir };
    writeFileSync(join(dir, "corrections.json"), '{"format": 9}');
    const correct = ["2026-12-03T00:00:00Z", "--series", PREMIUM, ...person];
    for (const [name, argv] of [
      ["requests", []],
      ["correct", correct],
    ] as const) {
      const shown = await cadf(name, [...argv], env);
      expect(shown).toMatchObject({ code: 2, stdout: "" });
      expect(shown.stderr).toMatch(/could not be read: .*corrections\.json has format 9/);
    }
  });

  it("cadf requests lists the files it cannot read beside the others", async () => {
    const { dir } = await published();
    const env = { CADF_STATE_DIR: dir };
    mkdirSync(join(dir, "requests", "0.json"));
    mkdirSync(join(dir, "requests", "refused"));
    writeFileSync(join(dir, "requests", "refused", "zz.json"), "x");
    expect((await cadf("freeze", [PREMIUM, ...person], env)).code).toBe(0);
    const { code, stdout } = await cadf("requests", [], env);
    expect(code).toBe(0);
    expect(stdout).toMatch(/Waiting for the next sweep\n {2}\S+ {2}freeze /);
    expect(stdout).toMatch(/Request files that cannot be read\n {2}0 {2}EISDIR/);
    expect(stdout).toMatch(/zz {2}not a request\n {4}refused: .*zz\.json is not JSON/);
    const listing = JSON.parse((await cadf("requests", ["--json"], env)).stdout);
    expect(listing.unreadable).toEqual([{ id: "0", error: expect.stringContaining("EISDIR") }]);
  });
});
