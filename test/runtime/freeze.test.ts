import { describe, expect, it } from "vitest";
import { canonicalize, sha256Hex, utf8 } from "../../src/core/index.js";
import {
  ManualClock,
  MemoryStore,
  type Methodology,
  methodologyHash,
} from "../../src/publisher/index.js";
import {
  assertFreezeChange,
  type CorrectionTask,
  checkFreezeTarget,
  effectiveMethodology,
  effectiveMethodologyAt,
  type FreezeChange,
  FreezeConflictError,
  type FreezeRecord,
  freezeStatus,
  MemoryFreezeStore,
  methodologyWithHash,
  runJob,
  unknownFreezeTargets,
} from "../../src/runtime/index.js";
import { EXAMPLE_ASSET, exampleMethodology, feedEnv } from "../helpers/feed.js";
import { addDays } from "../helpers/time.js";

const FEED = "example-equity";
const ONBOARDED = "example.com/issuers_count";
const VALUATION = "equity-aggregate/valuation_usd";
const LEDGER = "example.com/transactions_count";

function rec(
  kind: "series" | "tag",
  target: string,
  over: Partial<FreezeRecord> = {},
): FreezeRecord {
  return {
    feedId: FEED,
    kind,
    target,
    version: 1,
    frozen: true,
    reason: "r",
    changedBy: "a@example.com",
    createdAt: "2026-06-15T00:00:00.000Z",
    ...over,
  };
}

function change(over: Partial<FreezeChange> = {}): FreezeChange {
  return {
    feedId: FEED,
    kind: "tag",
    target: "customer",
    frozen: true,
    reason: "incident review",
    changedBy: "a@example.com",
    expectedVersion: 0,
    ...over,
  };
}

/**
 * Pinned names and hashes of the example methodology under a freeze.
 *
 * Declarations name the frozen methodology, so these change only with it.
 */
const REPLAY = {
  tag_customer: {
    name: "example-equity-0.1.freeze-d33c407faa49",
    hash: "d2b0f8426fc601d88d5fa11067ff4a999e66a5377c1b1edca58f3049184cda57",
  },
  series_onboarded: {
    name: "example-equity-0.1.freeze-002958ff493a",
    hash: "c8923e11082c109e04af1b12d4e58fd02d7c514654655b65d47140560870daa0",
  },
  both: {
    name: "example-equity-0.1.freeze-0a96a6232c97",
    hash: "4f157e21581e004a2353633cb9f97c351de1946851a67875c6080000888a767f",
  },
};

describe("effectiveMethodology", () => {
  const base = exampleMethodology();

  it("is the file itself with no active freeze", () => {
    expect(effectiveMethodology(base, [])).toBe(base);
    expect(effectiveMethodology(base, [rec("tag", "customer", { frozen: false })])).toBe(base);
    // Another feed's freeze does not apply.
    expect(effectiveMethodology(base, [rec("tag", "customer", { feedId: "other" })])).toBe(base);
  });

  it("names and hashes a frozen methodology the same way in every version", () => {
    const cases: Record<keyof typeof REPLAY, FreezeRecord[]> = {
      tag_customer: [rec("tag", "customer")],
      series_onboarded: [rec("series", ONBOARDED)],
      both: [rec("tag", "customer"), rec("series", ONBOARDED)],
    };
    for (const [k, freezes] of Object.entries(cases)) {
      const m = effectiveMethodology(base, freezes);
      expect({ name: m.name, hash: methodologyHash(m) }).toEqual(REPLAY[k as keyof typeof REPLAY]);
    }
  });

  it("freezes a tag and says so in the description", () => {
    const m = effectiveMethodology(base, [rec("tag", "customer")]);
    expect(m.name).toMatch(/^example-equity-0\.1\.freeze-[0-9a-f]{12}$/);
    expect(m.freeze_tags).toEqual(["customer"]);
    expect(m.description).toBe(
      `${base.description} Operator freeze on top of ${base.name}: every metric tagged customer.`,
    );
    // The suffix is the canonical overlay's digest.
    const overlay = { series: [], tags: ["customer"] };
    expect(m.name.endsWith(sha256Hex(utf8(canonicalize(overlay))).slice(0, 12))).toBe(true);
  });

  it("freezes one series; clearing never loosens the methodology's own freeze", () => {
    const m = effectiveMethodology(base, [rec("series", ONBOARDED)]);
    expect(m.metrics.find((x) => x.key === ONBOARDED)?.rule?.freeze).toBe(true);
    const fileFrozen: Methodology = {
      ...base,
      metrics: base.metrics.map((x) =>
        x.key === LEDGER ? { ...x, rule: { ...x.rule, freeze: true } } : x,
      ),
    };
    const cleared = [rec("series", LEDGER, { version: 2, frozen: false })];
    expect(effectiveMethodology(fileFrozen, cleared)).toBe(fileFrozen);
    // A freeze of what the file already freezes changes nothing.
    expect(effectiveMethodology(fileFrozen, [rec("series", LEDGER)])).toBe(fileFrozen);
  });

  it("ignores and reports a freeze of an unknown series or tag", () => {
    const stale = [rec("series", "equity-aggregate/nope"), rec("tag", "nope")];
    expect(effectiveMethodology(base, stale)).toBe(base);
    expect(unknownFreezeTargets(base, stale)).toEqual(stale);
    expect(checkFreezeTarget(base, { kind: "series", target: "equity-aggregate/nope" })[0]).toMatch(
      /^unknown series equity-aggregate\/nope; known: /,
    );
    expect(checkFreezeTarget(base, { kind: "tag", target: "nope" })[0]).toMatch(
      /^no metric carries tag nope; tags: /,
    );
    expect(checkFreezeTarget(base, { kind: "tag", target: "customer" })).toEqual([]);
  });

  it("reports what freezes each series", () => {
    const status = freezeStatus(base, [rec("tag", "customer")]);
    expect(status.find((s) => s.series === `${VALUATION}:${EXAMPLE_ASSET}`)?.frozenBy).toEqual([
      "operator tag customer (a@example.com)",
    ]);
    expect(status.find((s) => s.series === `${ONBOARDED}:${EXAMPLE_ASSET}`)?.frozenBy).toEqual([]);
  });
});

describe("MemoryFreezeStore", () => {
  it("records versions, loads the state at a time, and refuses a stale change", async () => {
    const clock = new ManualClock("2026-06-10T00:00:00Z");
    const store = new MemoryFreezeStore(() => clock.now());
    const first = await store.record(change());
    expect(first).toMatchObject({
      version: 1,
      frozen: true,
      createdAt: "2026-06-10T00:00:00.000Z",
    });
    clock.set("2026-06-20T00:00:00Z");
    await store.record(change({ frozen: false, expectedVersion: 1, reason: "review done" }));
    await expect(store.record(change({ expectedVersion: 1 }))).rejects.toBeInstanceOf(
      FreezeConflictError,
    );

    expect(await store.load(FEED)).toMatchObject([{ version: 2, frozen: false }]);
    expect(await store.load(FEED, { asOf: new Date("2026-06-15T00:00:00Z") })).toMatchObject([
      { version: 1, frozen: true },
    ]);
    // asOf is exclusive.
    expect(await store.load(FEED, { asOf: new Date("2026-06-10T00:00:00Z") })).toEqual([]);
    expect((await store.history(FEED)).map((r) => r.version)).toEqual([1, 2]);
  });

  it("hands out copies, so changing a returned record never rewrites the store", async () => {
    const store = new MemoryFreezeStore(() => new Date("2026-06-10T00:00:00Z"));
    const recorded = await store.record(change());
    recorded.frozen = false;
    const [loaded] = await store.load(FEED);
    if (!loaded) throw new Error("no record");
    loaded.frozen = false;
    loaded.reason = "edited";
    const [listed] = await store.history(FEED);
    if (!listed) throw new Error("no history");
    listed.version = 99;
    expect(await store.load(FEED)).toMatchObject([{ version: 1, frozen: true }]);
    expect(await store.history(FEED)).toMatchObject([{ version: 1, frozen: true }]);
    expect((await store.load(FEED))[0]?.reason).not.toBe("edited");
  });

  it("needs an author, a reason and a valid expected version", () => {
    expect(() => assertFreezeChange(change({ changedBy: " " }))).toThrow("changedBy is required");
    expect(() => assertFreezeChange(change({ reason: "" }))).toThrow(
      "a freeze change needs a reason",
    );
    expect(() => assertFreezeChange(change({ expectedVersion: -1 }))).toThrow(
      "expectedVersion must be a non-negative integer",
    );
  });
});

describe("methodologyWithHash", () => {
  it("finds the methodology the newest change left in force", async () => {
    const base = exampleMethodology();
    let at = new Date("2026-06-15T00:00:00Z");
    const freezes = new MemoryFreezeStore(() => at);
    await freezes.record(change());
    at = new Date("2026-06-16T00:00:00Z");
    await freezes.record(change({ kind: "series", target: ONBOARDED }));
    const both = effectiveMethodology(base, await freezes.load(FEED));
    expect(both).not.toBe(base);
    expect(await methodologyWithHash(freezes, base)(methodologyHash(both))).toEqual(both);
  });

  it("finds the methodology of any point in the freeze history by its hash", async () => {
    const base = exampleMethodology();
    let at = new Date("2026-06-15T00:00:00Z");
    const freezes = new MemoryFreezeStore(() => at);
    await freezes.record(change());
    const tagged = effectiveMethodology(base, await freezes.load(FEED));
    at = new Date("2026-06-16T00:00:00Z");
    await freezes.record(change({ kind: "series", target: ONBOARDED }));
    const both = effectiveMethodology(base, await freezes.load(FEED));
    at = new Date("2026-06-17T00:00:00Z");
    await freezes.record(change({ frozen: false, expectedVersion: 1 }));
    at = new Date("2026-06-18T00:00:00Z");
    await freezes.record(
      change({ kind: "series", target: ONBOARDED, frozen: false, expectedVersion: 1 }),
    );
    expect(effectiveMethodology(base, await freezes.load(FEED))).toBe(base);

    const find = methodologyWithHash(freezes, base);
    expect(await find(methodologyHash(base))).toBe(base);
    expect(await find(methodologyHash(tagged))).toEqual(tagged);
    expect(await find(methodologyHash(both))).toEqual(both);
    expect(methodologyHash(tagged)).not.toBe(methodologyHash(both));
    expect(await find("00".repeat(32))).toBeNull();
  });

  it("tries the targets frozen last, however long ago each was first frozen", async () => {
    const base = exampleMethodology();
    const at = (n: number) => ({ createdAt: new Date(Date.UTC(2026, 0, 1 + n)).toISOString() });
    const others = Array.from({ length: 9 }, (_, n) => rec("tag", `tag-${n}`, at(n + 1)));
    const again = rec("tag", "customer", { ...at(20), version: 3 });
    // As when the clock was set back: no recorded time gives the freezes a day was decided under.
    const store = {
      history: async () => [rec("tag", "customer", at(0)), ...others, again],
      load: async () => [],
    };
    const wanted = effectiveMethodology(base, [again]);
    expect(await methodologyWithHash(store, base)(methodologyHash(wanted))).toEqual(wanted);
  });

  it("combines no freezes of two times when those of one time are the ones", async () => {
    const base = exampleMethodology();
    let at = 0;
    const kept = new MemoryFreezeStore(() => new Date(Date.UTC(2026, 0, 1 + at++)));
    for (let n = 0; n < 40; n++) await kept.record(change({ target: `tag-${n}` }));
    await kept.record(change());
    let reads = 0;
    const counted = (records: FreezeRecord[]) =>
      records.map((r) => ({
        ...r,
        get target() {
          reads++;
          return r.target;
        },
      }));
    const store = {
      history: (feedId: string) => kept.history(feedId),
      load: async (...args: Parameters<MemoryFreezeStore["load"]>) =>
        counted(await kept.load(...args)),
    };
    const wanted = effectiveMethodology(base, await kept.load(FEED));
    expect(await methodologyWithHash(store, base)(methodologyHash(wanted))).toEqual(wanted);
    // Each of 41 states has 41 records at most; the pairs of them read over 50,000.
    expect(reads).toBeLessThan(5_000);
  });
});

describe("methodologyWithHash after the clock was set back", () => {
  it.each([
    ["another target was frozen", change()],
    [
      "the freeze was cleared",
      change({ kind: "series", target: ONBOARDED, frozen: false, expectedVersion: 1 }),
    ],
  ])(
    "finds the freezes a day was decided under, though no time gives them once %s",
    async (_what, later) => {
      const base = exampleMethodology();
      let at = new Date("2026-06-15T00:00:00Z");
      const freezes = new MemoryFreezeStore(() => at);
      await freezes.record(change({ kind: "series", target: ONBOARDED }));
      const decided = effectiveMethodology(base, await freezes.load(FEED));
      // Recorded as earlier than the first: from then on every time has both.
      at = new Date("2026-06-14T00:00:00Z");
      await freezes.record(later);
      const find = methodologyWithHash(freezes, base);
      expect(await find(methodologyHash(decided))).toEqual(decided);
    },
  );
});

describe("a decided day after its freezes can no longer be found", () => {
  it.each([
    ["the file it was decided under", (m: Methodology) => m],
    ["a newer file", (m: Methodology) => ({ ...m, name: "example-equity-0.2" })],
  ])("finishes under the freezes it saved, with %s", async (_which, next) => {
    // More targets than `methodologyWithHash` combines, and one that the file freezes itself.
    const tags = Array.from({ length: 10 }, (_, n) => `tag-${n}`);
    const example = exampleMethodology();
    const base: Methodology = {
      ...example,
      freeze_tags: ["frozen-by-file"],
      metrics: example.metrics.map((m) =>
        m.key === VALUATION ? { ...m, tags: [...(m.tags ?? []), ...tags, "frozen-by-file"] } : m,
      ),
    };
    let at = new Date("2026-05-30T00:00:00Z");
    const freezes = new MemoryFreezeStore(() => at);
    const last = tags.pop() as string;
    for (const target of tags) await freezes.record(change({ target }));
    await freezes.record(change({ kind: "series", target: ONBOARDED }));

    const store = new MemoryStore();
    const env = feedEnv(store, { methodology: base });
    const run = (file: Methodology) =>
      runJob(
        {
          methodology: file,
          effectiveMethodology: effectiveMethodologyAt(freezes, file),
          methodologyFor: methodologyWithHash(freezes, file, [base]),
          context: (methodology) => ({ ...env.ctx, methodology }),
          alerts: { snapshot() {}, preview() {}, failed() {}, waiting() {} },
        },
        new Date("2026-06-02T00:30:00Z"),
      );
    env.ledger.loseNextReply = true;
    await expect(run(base)).rejects.toThrow("socket hang up");

    // The clock was set back: from now on every time gives the new target too.
    at = new Date("2026-05-29T00:00:00Z");
    await freezes.record(change({ target: last }));
    const { snapshots } = await run(next(base));
    expect(snapshots).toEqual([{ asOf: "2026-06-02T00:00:00Z", status: "published" }]);
    const [declaration] = env.ledger.declarations;
    const decided = effectiveMethodology(base, [
      ...tags.map((t) => rec("tag", t)),
      rec("series", ONBOARDED),
    ]);
    expect(declaration?.args.methodology_sha256).toBe(methodologyHash(decided));
  });
});

describe("job replay under a freeze", () => {
  it("produces the same declarations in every version", async () => {
    const base = exampleMethodology();
    const freezes = new MemoryFreezeStore(() => new Date("2026-06-15T00:00:00Z"));
    await freezes.record(change());
    const store = new MemoryStore();
    const env = feedEnv(store);
    const pending: CorrectionTask[] = [
      {
        id: "req-1",
        asOf: "2026-06-04T00:00:00Z",
        series: [ONBOARDED],
        requestedAt: new Date("2026-06-20T10:00:00Z"),
      },
    ];
    const result = await runJob(
      {
        methodology: base,
        effectiveMethodology: effectiveMethodologyAt(freezes, base),
        methodologyFor: methodologyWithHash(freezes, base),
        context: (methodology) => ({ ...env.ctx, methodology }),
        alerts: {
          snapshot: () => env.clock.advance(1_000),
          preview() {},
          failed() {},
          waiting() {},
        },
        corrections: {
          running: async () => [],
          claim: async () => pending.shift() ?? null,
          assign: async () => {},
          complete: async () => {},
          fail: async (id, error) => {
            throw new Error(`${id} ${error}`);
          },
        },
        isNotReady: () => false,
      },
      new Date("2026-07-02T00:30:00Z"),
    );
    expect(result.correction).toEqual({ id: "req-1", status: "done", revision: 2 });
    const decls = env.ledger.declarations.map((d) => ({ command_id: d.commandId, args: d.args }));
    expect(decls.map((d) => d.command_id)).toEqual([
      ...Array.from(
        { length: 31 },
        (_, i) => `cadf-example-equity-${addDays("2026-06-02T00:00:00Z", i)}-r1`,
      ),
      "cadf-example-equity-2026-06-04T00:00:00Z-r2",
    ]);
    // Frozen from the first cutoff after the freeze was recorded, and for the correction.
    const frozen = decls.filter((d) => d.args.methodology_sha256 === REPLAY.tag_customer.hash);
    expect(frozen[0]?.command_id).toBe("cadf-example-equity-2026-06-16T00:00:00Z-r1");
    expect(frozen.at(-1)?.command_id).toBe("cadf-example-equity-2026-06-04T00:00:00Z-r2");
    expect(sha256Hex(utf8(canonicalize(decls)))).toBe(
      "1ed35e273335128e37eda85c6cf1bf4980e62571c8b92000d83679fe8292a7e3",
    );
  }, 60_000);
});

describe("effectiveMethodology with a long base name", () => {
  const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;

  it("keeps the derived name within the schema's 128 characters", () => {
    const short = effectiveMethodology(exampleMethodology(), [rec("tag", "customer")]);
    const atLimit = { ...exampleMethodology(), name: "a".repeat(108) };
    const fitting = effectiveMethodology(atLimit, [rec("tag", "customer")]);
    expect(fitting.name).toBe(`${"a".repeat(108)}${short.name.slice(-20)}`);

    const longA = { ...exampleMethodology(), name: `${"a".repeat(120)}-one` };
    const longB = { ...exampleMethodology(), name: `${"a".repeat(120)}-two` };
    const a = effectiveMethodology(longA, [rec("tag", "customer")]);
    const b = effectiveMethodology(longB, [rec("tag", "customer")]);
    expect(a.name).toHaveLength(128);
    expect(a.name).toMatch(NAME_RE);
    expect(a.name.startsWith("a".repeat(108))).toBe(true);
    expect(a.name).not.toBe(b.name);
    expect(effectiveMethodology(longA, [rec("tag", "customer")]).name).toBe(a.name);
  });
});
