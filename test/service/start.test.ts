/** What the service checks before it serves or publishes, and what it says at its start. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ed25519SeedSigner,
  mlDsa65SeedSigner,
  type SigningKey,
  signingKeyIdFor,
  toBase64,
  utf8,
} from "../../src/core/index.js";
import { followFeed } from "../../src/index.js";
import { type LedgerClient, MemoryStore } from "../../src/publisher/index.js";
import { MemoryFeedReader } from "../../src/server/index.js";
import type { ServiceConfig } from "../../src/service/config.js";
import { FileArchive } from "../../src/service/file-adapters.js";
import { FileFreezeStore } from "../../src/service/file-freezes.js";
import type { StartOptions } from "../../src/service/options.js";
import { startService } from "../../src/service/service.js";
import { validateFeed } from "../../src/validate/index.js";
import { parseProfile } from "../../src/validate/profiles.js";
import { EXAMPLE, fetchAt, type TestService, testService } from "../helpers/service.js";

const services: TestService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.stop();
});
function service(overrides: Partial<ServiceConfig> = {}): TestService {
  const s = testService(overrides);
  services.push(s);
  return s;
}

type Json = Record<string, unknown>;
const example = () => JSON.parse(readFileSync(join(EXAMPLE, "methodology.json"), "utf8"));

/** Points `s` at the example methodology after `edit`. */
function editMethodology(s: TestService, edit: (m: Json & { metrics: Json[] }) => void): void {
  const m = example();
  edit(m);
  s.config.methodologyFile = join(s.dir, `methodology-${Math.random()}.json`);
  writeFileSync(s.config.methodologyFile, JSON.stringify(m));
}

describe("the methodology", () => {
  it("is refused when it breaks its profile, before anything is written", async () => {
    const s = service();
    editMethodology(s, (m) => Object.assign(m.metrics[0] as Json, { unit: "count" }));
    await expect(s.start()).rejects.toThrow(
      /coffee-0\.1 breaks its profile's rules.*unit count is not the profile's tonnes/,
    );
    expect(existsSync(s.config.stateDir)).toBe(false);
  });

  it("starts with a warning when the profile is not known", async () => {
    const s = service({ profileFiles: [] });
    await s.start();
    expect(s.log.lines.filter((l) => l.level === "warn")).toEqual([
      expect.objectContaining({
        message: "cadf methodology not fully checked",
        data: { warning: expect.stringContaining("example-warehouse/0.1 is not known") },
      }),
    ]);
  });

  it("names the profile file that does not exist, does not parse or repeats a profile", async () => {
    const bad = service();
    const file = join(bad.dir, "p.json");
    bad.config.profileFiles = [file];
    await expect(bad.start()).rejects.toThrow(`profile file ${file} does not exist`);
    writeFileSync(file, "{}");
    await expect(bad.start()).rejects.toThrow(file);
    bad.config.profileFiles = [join(EXAMPLE, "profile.json"), join(EXAMPLE, "profile.json")];
    await expect(bad.start()).rejects.toThrow("example-warehouse/0.1 is already defined");
  });

  it("is refused when its name was published with other content", async () => {
    const s = service();
    await (await s.start()).sweep();
    await s.stop();
    editMethodology(s, (m) => Object.assign(m, { description: "Another text." }));
    await expect(s.start()).rejects.toThrow(/coffee-0\.1/);
    editMethodology(s, (m) =>
      Object.assign(m, { description: "Another text.", name: "coffee-0.2" }),
    );
    await s.start();
  });

  it("is refused when it changes the unit of a released series", async () => {
    // Without its profile, which would refuse the unit before the store is asked.
    const s = service({ profileFiles: [] });
    await (await s.start()).sweep();
    await s.stop();
    editMethodology(s, (m) => {
      Object.assign(m, { name: "coffee-0.2" });
      Object.assign(m.metrics[0] as Json, { unit: "bags" });
    });
    await expect(s.start()).rejects.toThrow(
      /unit changed from tonnes to bags; a series keeps both for good, so publish it under a new key/,
    );
  });

  it("finishes a day decided under the file before", async () => {
    const s = service();
    let down = true;
    const ledger = new Proxy<LedgerClient>(s.ledger, {
      get(target, member) {
        if (member === "createDeclaration" && down)
          return () => Promise.reject(new Error("the ledger is down"));
        const value = Reflect.get(target, member);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const first = await s.start({ ledger });
    expect(await first.sweep()).toBeNull();
    await s.stop();

    down = false;
    editMethodology(s, (m) => Object.assign(m, { name: "coffee-0.2", description: "Another." }));
    const second = await s.start({ ledger });
    expect((await second.sweep())?.snapshots.map((x) => x.status)).toEqual(
      Array(3).fill("published"),
    );
    const { items } = await followFeed("http://feed.test", { fetch: fetchAt(second.url) }).sync();
    const versions = new Set(
      items.map((i) => i.verification.item?.evidence.methodology.split("/").at(-1)),
    );
    expect(items.every((i) => i.ok)).toBe(true);
    expect(versions).toEqual(new Set(["coffee-0.1", "coffee-0.2"]));
  });
});

describe("the signing key", () => {
  const refusal = (s: TestService, options: Partial<StartOptions> = {}): Promise<string> =>
    s.start(options).then(
      () => "it started",
      (e: Error) => e.message,
    );
  const retiredIn = (message: string): SigningKey[] =>
    JSON.parse(message.slice(message.indexOf("[")));

  it("rotates from Ed25519 to ML-DSA-65 with the entry the refusal prints", async () => {
    const s = service();
    await (await s.start()).sweep();
    await s.stop();

    s.config.signingAlg = "ml-dsa-65";
    const message = await refusal(s);
    expect(message).toMatch(/items of this feed are signed with .*CADF_RETIRED_KEYS/);
    const entries = retiredIn(message);
    expect(entries).toEqual([
      expect.objectContaining({ alg: "ed25519", status: "retired", key_id: expect.any(String) }),
    ]);

    s.config.retiredKeysFile = join(s.dir, "retired.json");
    writeFileSync(s.config.retiredKeysFile, JSON.stringify(entries));
    s.clock.set("2026-12-05T00:30:00Z");
    const next = await s.start();
    expect((await next.sweep())?.snapshots).toHaveLength(1);
    const profile = parseProfile(readFileSync(join(EXAMPLE, "profile.json"), "utf8"));
    const report = await validateFeed({
      baseUrl: "http://feed.test",
      fetch: fetchAt(next.url),
      profiles: [profile],
    });
    expect(report.findings.filter((f) => f.status === "fail")).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("is refused when the host's signer holds the party's key", async () => {
    const s = service({ demo: false, publisherParty: "example-publisher::1220" });
    const env = {
      CADF_LEDGER_JSON_API_URL: "http://ledger.invalid",
      CADF_LEDGER_PARTY_SEED: "01".repeat(32),
      CADF_LEDGER_SYNCHRONIZER_ID: "example-synchronizer::1220",
    };
    const start = (seed: number) =>
      startService(s.config, {
        env,
        log: s.log,
        clock: s.clock,
        autoSweep: false,
        signer: ed25519SeedSigner("coffee-key", new Uint8Array(32).fill(seed)),
      });
    await expect(start(1)).rejects.toThrow("CADF_LEDGER_PARTY_SEED must be another key than");
    await expect(start(2)).rejects.toThrow("not the key of example-publisher");
  });

  it("is refused while a snapshot is anchored and unsigned under the old key", async () => {
    const s = service();
    const seed = new Uint8Array(32).fill(1);
    const key = await ed25519SeedSigner("", seed).publicKey();
    const inner = ed25519SeedSigner(signingKeyIdFor("coffee", key), seed);
    const signer = { ...inner, sign: () => Promise.reject(new Error("the KMS is down")) };
    signer.publicKey = () => inner.publicKey();
    expect(await (await s.start({ signer })).sweep()).toBeNull();
    await s.stop();

    s.config.signingSeed = new Uint8Array(32).fill(2);
    await expect(s.start()).rejects.toThrow(
      /snapshot 2026-12-02T00:00:00Z r1 is anchored but not signed under signing key .* Start with the old key/,
    );
    s.config.signingSeed = seed;
    expect((await (await s.start()).sweep())?.snapshots).toHaveLength(3);
  });

  it("counts a snapshot that is signed and not published yet as signed with the old key", async () => {
    const s = service();
    const archive = new FileArchive(join(s.config.stateDir, "archive"));
    let left = Infinity;
    const failing = {
      get: (key: string) => archive.get(key),
      put: async (...args: Parameters<FileArchive["put"]>) => {
        if (args[0].includes("2026-12") && left-- <= 0) throw new Error("the disk is full");
        return archive.put(...args);
      },
    };
    // The first day of all is signed and not published: no published item names the key.
    left = 0;
    expect(await (await s.start({ archive: failing })).sweep()).toBeNull();
    await s.stop();
    s.config.signingSeed = new Uint8Array(32).fill(2);
    const [entry] = retiredIn(await refusal(s));
    if (!entry) throw new Error("no entry printed");
    const early = { ...entry, valid_from: "2025-01-01T00:00:00Z", valid_until: entry.valid_from };
    const late = { ...entry, valid_from: "2026-12-10T00:00:00Z", valid_until: null };
    await expect(s.start({ configuredKeys: [late] })).rejects.toThrow(/when it first signed/);
    const other = toBase64(await ed25519SeedSigner("", new Uint8Array(32).fill(3)).publicKey());
    await expect(s.start({ configuredKeys: [{ ...early, public_key: other }] })).rejects.toThrow(
      /is not the one/,
    );
    // The new key finishes the day without the old signer, and readers can verify it.
    const next = await s.start({ configuredKeys: [entry] });
    expect((await next.sweep())?.snapshots).toHaveLength(3);
    const { items } = await followFeed("http://feed.test", { fetch: fetchAt(next.url) }).sync();
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.ok)).toBe(true);
    expect(new Set(items.map((i) => i.verification.item?.signature?.key_id)).size).toBe(2);
  });

  it("is refused when a listed key does not cover what it signed, or is the active one", async () => {
    const s = service();
    await (await s.start()).sweep();
    await s.stop();
    s.config.signingSeed = new Uint8Array(32).fill(2);
    const [entry] = retiredIn(await refusal(s));
    if (!entry) throw new Error("no entry printed");
    const late = { ...entry, valid_from: "2026-12-10T00:00:00Z", valid_until: null };
    await expect(s.start({ configuredKeys: [late] })).rejects.toThrow(/when it first signed/);
    const early = { ...entry, valid_until: entry.valid_from.replace("2026", "2025") };
    await expect(
      s.start({ configuredKeys: [{ ...early, valid_from: "2025-01-01T00:00:00Z" }] }),
    ).rejects.toThrow(/when it last signed/);
    await s.start({ configuredKeys: [entry] });
    await s.stop();
    s.config.signingSeed = new Uint8Array(32).fill(1);
    await expect(s.start({ configuredKeys: [entry] })).rejects.toThrow(/listed as retired/);
  });

  it("is refused when a listed key is not the one that signed, or is listed twice", async () => {
    const s = service();
    await (await s.start()).sweep();
    await s.stop();
    s.config.signingSeed = new Uint8Array(32).fill(2);
    const [entry] = retiredIn(await refusal(s));
    if (!entry) throw new Error("no entry printed");
    const other = toBase64(await ed25519SeedSigner("", new Uint8Array(32).fill(3)).publicKey());
    await expect(s.start({ configuredKeys: [{ ...entry, public_key: other }] })).rejects.toThrow(
      /is not the one its items were signed with/,
    );
    s.config.retiredKeysFile = join(s.dir, "retired.json");
    writeFileSync(s.config.retiredKeysFile, JSON.stringify([entry]));
    await expect(s.start({ configuredKeys: [entry] })).rejects.toThrow(/is listed twice/);
    await s.start();
  });

  it("prints the key that signed when its id had another key before", async () => {
    const s = service();
    const signerOf = (id: string, seed: number) =>
      ed25519SeedSigner(id, new Uint8Array(32).fill(seed));
    await s.start({ signer: signerOf("coffee-key", 1) });
    await s.stop();
    const signer = signerOf("coffee-key", 2);
    await (await s.start({ signer })).sweep();
    await s.stop();
    const next = signerOf("coffee-key-2", 3);
    const entries = retiredIn(await refusal(s, { signer: next }));
    expect(entries.map((e) => e.public_key)).toEqual([toBase64(await signer.publicKey())]);
    await s.start({ signer: next, configuredKeys: entries });
  });

  it("prints a complete entry after one start with an old key that was never kept", async () => {
    const s = service();
    const [old, current] = [1, 2].map((n) => new Uint8Array(32).fill(n));
    await (await s.start()).sweep();
    await s.stop();
    s.config.signingSeed = current ?? null;
    const kept = retiredIn(await refusal(s));
    s.clock.set("2026-12-05T00:30:00Z");
    await (await s.start({ configuredKeys: kept })).sweep();
    await s.stop();
    // Version 0.14 took another seed without a word and kept no public keys.
    rmSync(join(s.config.stateDir, "keys"), { recursive: true });

    const message = await refusal(s);
    expect(message).toContain(
      `does not hold the one of ${kept[0]?.key_id} yet: start once with that key`,
    );
    expect(retiredIn(message)).toEqual([
      { ...kept[0], public_key: "<padded base64 of the raw public key>" },
    ]);
    expect(message).toContain("Save this as a file, once it is complete");
    s.config.signingSeed = old ?? null;
    expect(await refusal(s)).toMatch(/items of this feed are signed with/);
    s.config.signingSeed = current ?? null;
    const complete = await refusal(s);
    expect(complete).not.toContain("does not hold");
    expect(retiredIn(complete)).toEqual(kept);
    await s.start({ configuredKeys: kept });
  });

  it("writes a damaged kept key again, and asks for a start with that key until then", async () => {
    const s = service();
    await (await s.start()).sweep();
    await s.stop();
    const [name] = readdirSync(join(s.config.stateDir, "keys"));
    const file = join(s.config.stateDir, "keys", String(name));
    const kept = readFileSync(file, "utf8");
    writeFileSync(file, kept.slice(0, 20));
    const next = ed25519SeedSigner("coffee-key-2", new Uint8Array(32).fill(2));
    expect(await refusal(s, { signer: next })).toMatch(/start once with that key, which saves it/);
    await s.start();
    expect(readFileSync(file, "utf8")).toBe(kept);
  });

  it("does not promise to keep a key for a demo, which keeps nothing", async () => {
    const s = service({ demo: true });
    const store = new MemoryStore();
    const storage = { store, reader: MemoryFeedReader.fromStore(store, "coffee") };
    await (await s.start({ storage })).sweep();
    await s.stop();
    s.config.signingSeed = new Uint8Array(32).fill(2);
    const message = await refusal(s, { storage });
    expect(retiredIn(message)).toHaveLength(1);
    expect(message).not.toContain("start once with that key");
  });

  it("keeps an old key also when a day still waits for the new one's signature", async () => {
    const s = service();
    const seed = new Uint8Array(32).fill(2);
    const inner = ed25519SeedSigner("coffee-key-2", seed);
    const signer = { ...inner, sign: () => Promise.reject(new Error("the KMS is down")) };
    signer.publicKey = () => inner.publicKey();
    await (await s.start()).sweep();
    await s.stop();
    const configuredKeys = retiredIn(await refusal(s, { signer }));
    s.clock.set("2026-12-05T00:30:00Z");
    expect(await (await s.start({ signer, configuredKeys })).sweep()).toBeNull();
    await s.stop();
    rmSync(join(s.config.stateDir, "keys"), { recursive: true });

    expect(await refusal(s)).toMatch(/snapshot 2026-12-05T00:00:00Z r1 is anchored but not signed/);
    expect(retiredIn(await refusal(s, { signer: inner }))).toEqual(configuredKeys);
  });

  it("is refused when a listed key has a time that does not exist", async () => {
    const s = service();
    await (await s.start()).sweep();
    await s.stop();
    s.config.signingSeed = new Uint8Array(32).fill(2);
    const [entry] = retiredIn(await refusal(s));
    if (!entry) throw new Error("no entry printed");
    for (const over of [
      { valid_from: "2026-11-31T00:00:00Z" },
      { valid_until: "2026-12-32T00:00:00Z" },
    ])
      await expect(s.start({ configuredKeys: [{ ...entry, ...over }] })).rejects.toThrow(
        /configured key 0\.valid_(from|until) must be an RFC 3339 UTC time/,
      );
  });

  it("is refused when a key of the host's own is one no reader accepts, though it signed nothing", async () => {
    const s = service();
    const spare = {
      key_id: "spare",
      alg: "ed25519",
      public_key: toBase64(new Uint8Array(32).fill(7)),
      status: "retired",
      valid_from: "2026-01-01T00:00:00Z",
      valid_until: null,
    } as const;
    for (const [over, problem] of [
      [{ public_key: "AAAA" }, /configured key 0\.public_key must be padded base64 of 32 bytes/],
      [{ alg: "rsa" }, /configured key 0\.alg must be/],
      [{ note: "x" }, /configured key 0 has unknown member note/],
    ] as const)
      await expect(
        s.start({ configuredKeys: [{ ...spare, ...over } as SigningKey] }),
      ).rejects.toThrow(problem);
    const signer = {
      ...ed25519SeedSigner("own", new Uint8Array(32)),
      publicKey: async () => utf8("x"),
    };
    await expect(s.start({ signer })).rejects.toThrow(/the signer's key\.public_key must be/);
    await s.start({ configuredKeys: [spare] });
  });

  it("checks an entry for the key it signs with, and that key against what is published", async () => {
    const s = service();
    const seed = new Uint8Array(32).fill(1);
    const publicKey = await ed25519SeedSigner("", seed).publicKey();
    const signer = ed25519SeedSigner("coffee-key", seed);
    const entry: SigningKey = {
      key_id: "coffee-key",
      alg: "ed25519",
      public_key: toBase64(publicKey),
      status: "active",
      valid_from: "2026-01-01T00:00:00Z",
      valid_until: null,
    };
    const start = (over: Partial<SigningKey>) =>
      s.start({ signer, configuredKeys: [{ ...entry, ...over }] });
    const another = ed25519SeedSigner("coffee-key", new Uint8Array(32).fill(2));
    const public_key = toBase64(await another.publicKey());
    await expect(start({ public_key })).rejects.toThrow(/with another public_key or alg/);
    await expect(start({ valid_until: "2027-01-01T00:00:00Z" })).rejects.toThrow(/set it to null/);
    await expect(start({ valid_from: "2026-12-04T00:30:01Z" })).rejects.toThrow(
      /set it to 2026-12-04T00:30:00Z or earlier/,
    );
    await (await start({ valid_from: "2026-12-04T00:30:00Z" })).sweep();
    await s.stop();
    await expect(start({ valid_from: "2026-12-10T00:00:00Z" })).rejects.toThrow(
      /when it first signed/,
    );
    await expect(s.start({ signer: another })).rejects.toThrow(/is the id of another key/);

    // Nor does a newest day that is anchored and not signed hide it.
    const down = { ...signer, sign: () => Promise.reject(new Error("the KMS is down")) };
    down.publicKey = () => signer.publicKey();
    s.clock.set("2026-12-05T00:30:00Z");
    expect(await (await s.start({ signer: down })).sweep()).toBeNull();
    await s.stop();
    await expect(s.start({ signer: another })).rejects.toThrow(/is the id of another key/);
  });

  it("takes an anchored day that is not signed yet for the first use of the key", async () => {
    const s = service();
    const seed = new Uint8Array(32).fill(1);
    const signer = ed25519SeedSigner("coffee-key", seed);
    const down = { ...signer, sign: () => Promise.reject(new Error("the KMS is down")) };
    down.publicKey = () => signer.publicKey();
    expect(await (await s.start({ signer: down })).sweep()).toBeNull();
    await s.stop();
    s.clock.set("2026-12-04T01:30:00Z");
    const entry: SigningKey = {
      key_id: "coffee-key",
      alg: "ed25519",
      public_key: toBase64(await signer.publicKey()),
      status: "active",
      valid_from: "2026-12-04T01:00:00Z",
      valid_until: null,
    };
    await expect(s.start({ signer, configuredKeys: [entry] })).rejects.toThrow(
      /when it first signed/,
    );
  });

  it("takes a signer of the host's, and then needs no seed", async () => {
    const s = service({ signingSeed: null });
    const seed = new Uint8Array(32).fill(9);
    const key = await mlDsa65SeedSigner("", seed).publicKey();
    const signer = mlDsa65SeedSigner(signingKeyIdFor("coffee", key, "ml-dsa-65"), seed);
    const running = await s.start({ signer });
    await running.sweep();
    const { items } = await followFeed("http://feed.test", { fetch: fetchAt(running.url) }).sync();
    expect(items.map((i) => [i.ok, i.verification.item?.signature?.key_id])).toEqual(
      Array(9).fill([true, signer.keyId]),
    );
  });
});

describe("a start that fails once its checks passed", () => {
  it("changes nothing the running service left for the operator commands and a key change", async () => {
    const s = service();
    const signerOf = (seed: number) =>
      ed25519SeedSigner("coffee-key", new Uint8Array(32).fill(seed));
    s.config.port = (await s.start({ signer: signerOf(1) })).port;
    const files = ["service.json", "keys/coffee-key.json"].map((f) => join(s.config.stateDir, f));
    const before = files.map((f) => readFileSync(f, "utf8"));

    editMethodology(s, (m) => Object.assign(m, { name: "coffee-0.2" }));
    await expect(s.start({ signer: signerOf(2) })).rejects.toThrow(/EADDRINUSE/);
    expect(files.map((f) => readFileSync(f, "utf8"))).toEqual(before);
  });

  it("leaves no server behind when what it writes then cannot be saved", async () => {
    const s = service();
    s.config.port = (await s.start()).port;
    await s.stop();
    const file = join(s.config.stateDir, "service.json");
    rmSync(file);
    mkdirSync(file);
    await expect(s.start()).rejects.toThrow(/EISDIR|EEXIST|ENOTEMPTY|EPERM/);
    rmSync(file, { recursive: true });
    await s.start();
  });
});

describe("the start log", () => {
  it("says when a feed that starts later is first published, and when pages list it", async () => {
    const s = service({
      schedule: { every: "P1D", from: "2026-12-05T00:00:00Z" },
      settleSeconds: 120,
    });
    await s.start();
    expect(s.log.lines).toEqual([
      {
        level: "warn",
        message: "cadf nothing to publish yet: a snapshot is published once its as_of has passed",
        data: {
          first_as_of: "2026-12-05T00:00:00Z",
          sweep_minutes: 60,
        },
      },
      {
        level: "info",
        message: "cadf feed pages list a snapshot some time after it is published",
        data: { settle_seconds: 120 },
      },
    ]);
  });

  it("warns of a freeze that names nothing in the methodology", async () => {
    const s = service();
    const freezes = new FileFreezeStore(join(s.config.stateDir, "freezes.json"));
    await freezes.record({
      feedId: "coffee",
      kind: "tag",
      target: "gone",
      frozen: true,
      reason: "r",
      changedBy: "ops",
      expectedVersion: 0,
    });
    await s.start();
    expect(s.log.lines[0]?.data).toEqual({ kind: "tag", target: "gone" });
  });

  it("keeps nothing in a demo", async () => {
    const s = service({ demo: true, signingSeed: null, publisherParty: null });
    await (await s.start()).sweep();
    expect(readdirSync(s.dir)).toEqual([]);
  });
});
