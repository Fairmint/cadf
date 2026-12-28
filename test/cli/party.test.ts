/** `cadf party`: the key's file, what is printed, and what it refuses. */
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cadf } from "./run.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cadf-party-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
const run = (argv: string[], env: Record<string, string> = {}) =>
  cadf(["party", ...argv], undefined, env);

it("makes a key once, prints its public half, and never writes over it", async () => {
  const file = join(dir, "party.seed");
  const made = await run(["new-key", file]);
  const seed = readFileSync(file, "utf8").trim();
  expect(made).toMatchObject({ code: 0, stdout: expect.stringMatching(/fingerprint +1220/) });
  expect(seed).toMatch(/^[0-9a-f]{64}$/);
  expect(made.stdout + made.stderr).not.toContain(seed);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

  expect(await run(["new-key", file])).toMatchObject({ code: 2 });
  expect(readFileSync(file, "utf8").trim()).toBe(seed);
  const shown = await run(["show-key"], { CADF_LEDGER_PARTY_SEED: seed });
  expect(shown).toEqual({ code: 0, stdout: made.stdout, stderr: "" });
});

const env = {
  CADF_LEDGER_PARTY_SEED: "07".repeat(32),
  CADF_LEDGER_SYNCHRONIZER_ID: `example-synchronizer::1220${"11".repeat(32)}`,
  CADF_LEDGER_JSON_API_URL: "https://participant.example",
};
const create = ["create", "example-publisher", "--participant", `p::1220${"22".repeat(32)}`];

it("says what is missing or wrong, without the seed", async () => {
  const cases: [string[], Record<string, string>, string][] = [
    [[], {}, "say new-key <file>"],
    [["new-key"], {}, "say new-key <file>"],
    [["show-key"], {}, "CADF_LEDGER_PARTY_SEED is required"],
    [["show-key"], { CADF_LEDGER_PARTY_SEED: "secret" }, "must be 64 hex characters"],
    [["create", "example-publisher"], env, "--participant <id> is required"],
    [["create", "a::b", "--participant", "p"], env, "a party's name is"],
    [create, { ...env, CADF_LEDGER_SYNCHRONIZER_ID: "" }, "CADF_LEDGER_SYNCHRONIZER_ID is req"],
  ];
  for (const [argv, vars, message] of cases) {
    const ran = await run(argv, vars);
    expect(ran, argv.join(" ")).toMatchObject({
      code: 2,
      stdout: "",
      stderr: expect.stringContaining(message),
    });
    expect(ran.stderr).not.toContain("secret");
  }
});

it("exits 1 when the participant refuses", async () => {
  vi.stubGlobal("fetch", async () => new Response("PERMISSION_DENIED", { status: 403 }));
  expect(await run(create, env)).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/the party was not created: .*403.*PERMISSION_DENIED/),
  });
});
