/**
 * Two feeds that name one sources file by two paths, in Node itself: the
 * modules of a test are loaded by Vitest, which takes each path for a module.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testFeeds } from "../helpers/feeds.js";

const bundle = mkdtempSync(join(tmpdir(), "cadf-bundle-"));
const cli = join(bundle, "cli.mjs");
beforeAll(async () => {
  const entry = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
  const to = { platform: "node", format: "esm", outfile: cli } as const;
  await build({ entryPoints: [entry], bundle: true, ...to });
});
afterAll(() => rmSync(bundle, { recursive: true }));

// It says which feed's `name.mjs` it got. Having no source, it ends the check and the start.
const SOURCES = `
import { appendFileSync } from "node:fs";
import name from "../name.mjs";
const log = (word) => appendFileSync(process.env.TEST_LOG, word + " " + name + "\\n");
export const sources = () => {
  log("open");
  return {};
};
export const close = () => log("close");
`;

it.each([
  ["check", "once, as Node loads it once", [], ["real"]],
  ["serve", "once, as Node loads it once", [], ["real"]],
  ["check", "for each when Node loads it for each", ["--preserve-symlinks"], ["coffee", "tea"]],
  ["serve", "for each when Node loads it for each", ["--preserve-symlinks"], ["coffee", "tea"]],
])("cadf %s opens and closes a linked sources file %s", (command, _, flags, names) => {
  const f = testFeeds();
  for (const name of ["real", "coffee", "tea"]) {
    mkdirSync(join(f.dir, name));
    f.set(join(name, "name.mjs"), `export default "${name}";`);
  }
  mkdirSync(join(f.dir, "real", "lib"));
  f.set(join("real", "lib", "sources.mjs"), SOURCES);
  for (const id of ["coffee", "tea"]) {
    // A junction needs no rights on Windows.
    symlinkSync(join(f.dir, "real", "lib"), join(f.dir, id, "lib"), "junction");
    Object.assign(f.feeds[id] ?? {}, { sources: `${id}/lib/sources.mjs` });
  }
  f.set("feeds.json", JSON.stringify({ feeds: f.feeds }));
  const log = join(f.dir, "log");
  const argv = [...flags, cli, command];
  if (command === "check") argv.push("--feeds", join(f.dir, "feeds.json"));
  const env = { ...process.env, ...f.env, TEST_LOG: log };
  const { status, stdout, stderr } = spawnSync(process.execPath, argv, { env, encoding: "utf8" });
  expect(stdout + stderr).toContain("has no source for source_key");
  expect(status).not.toBe(0);
  const lines = names.flatMap((name) => [`close ${name}`, `open ${name}`]);
  expect(readFileSync(log, "utf8").trim().split("\n").sort()).toEqual(lines.sort());
});
