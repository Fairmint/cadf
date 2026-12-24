/** The keys `cadf validate --state` records: discovery may not list another one under a recorded id. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519PublicKeyFromSeed, type SigningKey } from "../src/core/index.js";
import { createTestFeed, type TestFeed } from "../src/testing/index.js";
import { validateFeed } from "../src/validate/index.js";
import { cadf } from "./cli/run.js";
import { type Host, hostOf } from "./helpers/host.js";

let test: TestFeed;
let host: Host;
let dir: string;
const run = () => cadf(["validate", host.baseUrl, "--state", join(dir, "state.json"), "--json"]);
const state = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));

beforeEach(async () => {
  test = await createTestFeed({ snapshots: 2 });
  host = hostOf(test);
  vi.stubGlobal("fetch", host.fetch);
  dir = mkdtempSync(join(tmpdir(), "cadf-keys-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

/** The host lists a key of its own under every id, in discovery and at `/keys/<id>`. */
const listOwnKey: Host["edit"] = (_path, doc) => {
  const public_key = Buffer.from(ed25519PublicKeyFromSeed(new Uint8Array(32).fill(99))).toString(
    "base64",
  );
  const keys = (doc.signing_keys ?? ("public_key" in doc ? [doc] : [])) as SigningKey[];
  for (const key of keys) Object.assign(key, { public_key });
};

describe("cadf validate --state: recorded keys", () => {
  it("records the key items were accepted under, and refuses another one under its id", async () => {
    expect((await run()).code).toBe(0);
    const recorded = state();
    const { signature } = test.items()[0] ?? {};
    expect(recorded.keys).toMatchObject([
      { feed_id: test.feedId, key_id: signature?.key_id, alg: "ed25519" },
    ]);
    await test.publish();
    host.edit = listOwnKey;
    const { code, stdout } = await run();
    expect(code).toBe(1);
    expect(JSON.parse(stdout).findings).toContainEqual(
      expect.objectContaining({
        status: "fail",
        check: "keys",
        message: expect.stringMatching(/lists another key under .* a rotation uses a new one/),
      }),
    );
    // Neither the new head nor the host's key is recorded.
    expect(state()).toEqual(recorded);
    host.edit = () => {};
    expect((await run()).code).toBe(0);
    expect(state().heads[0].size).toBe("3");
    expect(state().keys).toEqual(recorded.keys);
  });

  it("reads a state file without keys, and adds them", async () => {
    await run();
    const { heads, keys } = state();
    writeFileSync(join(dir, "state.json"), JSON.stringify({ heads }));
    expect((await run()).code).toBe(0);
    expect(state().keys).toEqual(keys);
  });

  it("does not fail when a recorded key is no longer listed, or is of another feed", async () => {
    const { keys = [] } = await validateFeed({ baseUrl: host.baseUrl, fetch: host.fetch });
    const [own] = keys;
    if (!own) throw new Error("a key is recorded");
    const recordedKeys = [
      { ...own, key_id: "an-older-key" },
      { ...own, feed_id: "another-feed", public_key: "AAAA" },
    ];
    const report = await validateFeed({ baseUrl: host.baseUrl, fetch: host.fetch, recordedKeys });
    expect(report.ok).toBe(true);
    expect(report.keys).toEqual([...recordedKeys, own]);
  });

  it("exits 2 on keys that are not recorded keys", async () => {
    writeFileSync(join(dir, "state.json"), JSON.stringify({ heads: [], keys: [{ key_id: "a" }] }));
    const { code, stderr } = await run();
    expect(code).toBe(2);
    expect(stderr).toMatch(/keys is not \[\{ feed_id, key_id, alg, public_key \}\]/);
  });
});
