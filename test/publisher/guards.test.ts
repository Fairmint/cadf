/**
 * The checks that stop a mistake before it is permanent: a methodology name
 * reused, a store restored from an old copy, a clock ahead of the ledger, a
 * mode or signing key changed after a submit; and the publication time.
 */
import { describe, expect, it, vi } from "vitest";
import { ed25519SeedSigner } from "../../src/core/index.js";
import { loggedDaysFirst } from "../../src/publisher/guards.js";
import {
  type ArchiveWriter,
  archiveMethodologyKey,
  assertMethodologyName,
  assertSeriesKept,
  ClockSkewError,
  errorContext,
  LogEntryHeldError,
  type LogOutput,
  ManualClock,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type PublisherContext,
  PublisherError,
  runCorrection,
  runSnapshot,
  runThrough,
  type SnapshotKey,
  SnapshotWarning,
  type Store,
  StoreBehindLedgerError,
} from "../../src/publisher/index.js";
import { addDays, daysBetween } from "../../src/rules/index.js";
import { MemoryFeedReader } from "../../src/server/index.js";
import { bundledProfiles } from "../../src/validate/index.js";
import { ledgerWith, storeWith } from "../helpers/delegate.js";
import { FEED_START, type FeedEnv, feedEnv } from "../helpers/feed.js";

const FEED = "example-equity";
const ONBOARDED = "example.com/companies_onboarded_count";
const day = (n: number) => addDays(FEED_START, n);
const key = (n: number, revision = 1): SnapshotKey => ({ feed_id: FEED, date: day(n), revision });

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

function setup(): FeedEnv & { store: MemoryStore } {
  const store = new MemoryStore();
  return { ...feedEnv(store), store };
}

/** The error a run fails with. */
async function failure(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the run to fail");
}

const withMethodology = (ctx: PublisherContext, methodology: Methodology): PublisherContext => ({
  ...ctx,
  methodology,
});

describe("a methodology edited without a new name", () => {
  const edit = (m: Methodology): Methodology => ({ ...m, description: `${m.description} Edited.` });

  /** Archives that refuse other bytes, each in its own way. */
  const archives: Record<string, (inner: FeedEnv["archive"]) => ArchiveWriter> = {
    "its own error": (inner) => inner,
    "a host's error named ArchiveConflictError": (inner) => ({
      put: (k, b, t) =>
        inner.put(k, b, t).catch(() => {
          throw Object.assign(new Error("412"), { name: "ArchiveConflictError" });
        }),
    }),
    "an unknown error, and get": (inner) => ({
      put: (k, b, t) =>
        inner.put(k, b, t).catch(() => {
          throw new Error("precondition failed");
        }),
      get: async (k) => inner.text(k) ?? null,
    }),
  };

  it.each(Object.keys(archives))(
    "is refused before anything is decided (the archive refuses with %s)",
    async (how) => {
      const env = setup();
      await runSnapshot(env.ctx, day(0));
      env.ctx.adapters.archive = must(archives[how])(env.archive);
      const edited = withMethodology(env.ctx, edit(env.ctx.methodology));

      const error = await failure(runSnapshot(edited, day(1)));
      expect(error).toBeInstanceOf(PublisherError);
      expect(error.message).toContain("already published with different content");
      expect(error.message).toContain("new name");
      expect(errorContext(error)).toEqual({ code: "methodology_name_reused", step: "decide" });
      expect(env.ledger.declarations).toHaveLength(1);
      expect(must(await env.store.loadSnapshot(key(1))).decide).toBeUndefined();
    },
  );

  it.each([
    ["restored", (m: Methodology) => m],
    ["renamed", (m: Methodology) => ({ ...edit(m), name: "example-equity-0.2" })],
  ] as const)("goes on once the file is %s", async (_how, fix) => {
    const env = setup();
    const original = env.ctx.methodology;
    await runSnapshot(env.ctx, day(0));
    await failure(runSnapshot(withMethodology(env.ctx, edit(original)), day(1)));
    const fixed = withMethodology(env.ctx, fix(original));
    expect((await runSnapshot(fixed, day(1))).status).toBe("published");
    expect((await runSnapshot(fixed, day(2))).status).toBe("published");
    expect(env.ledger.declarations).toHaveLength(3);
  });

  it("leaves the day free when the archive fails for another reason", async () => {
    const env = setup();
    const inner = env.archive;
    let down = true;
    env.ctx.adapters.archive = {
      put: async (k, b, t) => {
        if (down) throw new Error("archive unavailable");
        return inner.put(k, b, t);
      },
      get: async () => {
        throw new Error("archive unavailable");
      },
    };
    const error = await failure(runSnapshot(env.ctx, day(0)));
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(error.message).toBe("archive unavailable");
    expect(must(await env.store.loadSnapshot(key(0))).decide).toBeUndefined();
    down = false;
    expect((await runSnapshot(env.ctx, day(0))).status).toBe("published");
  });

  it("is refused by assertMethodologyName, for a service to call at start", async () => {
    const env = setup();
    const { methodology } = env.ctx;
    const archive = { get: async (k: string) => env.archive.text(k) ?? null };
    await assertMethodologyName(archive, methodology);
    await runSnapshot(env.ctx, day(0));
    expect(env.archive.text(archiveMethodologyKey(methodology))).toBeDefined();
    await assertMethodologyName(archive, methodology);
    const error = await failure(assertMethodologyName(archive, edit(methodology)));
    expect(errorContext(error).code).toBe("methodology_name_reused");
  });
});

/** The methodology under a new name, `edit` applied to the entry of ONBOARDED. */
function changed(m: Methodology, edit: Partial<Methodology["metrics"][number]>): Methodology {
  const metrics = m.metrics.map((x) => (x.key === ONBOARDED ? { ...x, ...edit } : x));
  return { ...m, name: "example-equity-0.2", metrics };
}

const VALUATION = "equity/valuation_usd";
/** What selects the holdout step of VALUATION. */
const CAP_TABLES = "example.com/cap_tables_count";

/** The methodology with the entry of `key` replaced by `edit` of it. */
function edited(
  m: Methodology,
  key: string,
  edit: (metric: Methodology["metrics"][number]) => Methodology["metrics"][number],
): Methodology {
  return { ...m, metrics: m.metrics.map((x) => (x.key === key ? edit(x) : x)) };
}

describe("a methodology that readers would refuse", () => {
  /** `run` fails with `methodology_invalid` and leaves nothing for `k` in the store. */
  async function refused(env: ReturnType<typeof setup>, run: Promise<unknown>, k: SnapshotKey) {
    const error = await failure(run);
    expect(error).toBeInstanceOf(PublisherError);
    expect(errorContext(error).code).toBe("methodology_invalid");
    expect(await env.store.loadSnapshot(k)).toBeNull();
    return error.message;
  }

  it("is refused when it changes the unit of a released series", async () => {
    const env = setup();
    const before = env.ctx.methodology;
    await assertSeriesKept(env.store, changed(before, { unit: "tonnes" }));
    await runSnapshot(env.ctx, day(0));
    const edited = changed(before, { unit: "tonnes" });
    const ctx = withMethodology(env.ctx, edited);
    const message = `${ONBOARDED}: unit changed from count to tonnes; a series keeps both for good, so publish it under a new key`;
    expect(await refused(env, runSnapshot(ctx, day(1)), key(1))).toBe(message);
    expect(await refused(env, runCorrection(ctx, day(0), [ONBOARDED]), key(0, 2))).toBe(message);
    // The same check for a service to make at its start.
    await expect(assertSeriesKept(env.store, edited)).rejects.toThrow(message);
    await assertSeriesKept(env.store, before);
    // Under a new key the unit is its own, and the feed goes on.
    const renamed = changed(before, { unit: "tonnes", key: "example.com/onboarded_tonnes" });
    expect((await runSnapshot(withMethodology(env.ctx, renamed), day(1))).status).toBe("published");
  });

  it("is refused when it changes the kind of a released series", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    const flow = changed(env.ctx.methodology, { kind: "flow", series_start: day(1) });
    await expect(assertSeriesKept(env.store, flow)).rejects.toThrow(
      `${ONBOARDED}: kind changed from point to flow`,
    );
  });

  it("compares the unit with the item in effect: a correction's, once it is anchored", async () => {
    const env = setup();
    const before = env.ctx.methodology;
    const tonnes = changed(before, { unit: "tonnes" });
    await runSnapshot(env.ctx, day(0));
    // Version 0.15 published a correction under another unit: hide the release from the check.
    const asBefore = (over: Partial<PublisherContext["adapters"]> = {}): PublisherContext => ({
      ...withMethodology(env.ctx, tonnes),
      adapters: {
        ...env.ctx.adapters,
        store: storeWith(env.store, { latestDecidedDate: async () => null }),
        ...over,
      },
    });
    const activeDeclarations = () => Promise.reject(new Error("ledger down"));
    const down = asBefore({ ledger: ledgerWith(env.ledger, { activeDeclarations }) });
    await expect(runCorrection(down, day(0), [ONBOARDED])).rejects.toThrow("ledger down");
    expect(must(await env.store.loadSnapshot(key(0, 2))).decide).toBeDefined();
    // Not anchored, so a hold would still repeat the first item.
    await assertSeriesKept(env.store, before);
    await expect(assertSeriesKept(env.store, tonnes)).rejects.toThrow("from count to tonnes");
    await runCorrection(asBefore(), day(0), [ONBOARDED]);

    await assertSeriesKept(env.store, tonnes);
    const message = `${ONBOARDED}: unit changed from tonnes to count`;
    await expect(assertSeriesKept(env.store, before)).rejects.toThrow(message);
    expect(await refused(env, runSnapshot(env.ctx, day(1)), key(1))).toContain(message);
    const next = await runSnapshot(withMethodology(env.ctx, tonnes), day(1));
    expect(next.state.sign?.items.find((i) => i.metric === ONBOARDED)?.unit).toBe("tonnes");
  });

  it("does not stop a day decided under the file before", async () => {
    const env = setup();
    env.ledger.loseNextReply = true;
    await expect(runSnapshot(env.ctx, day(0))).rejects.toThrow("socket hang up");
    env.ctx.config.profiles = new Map();
    expect((await runSnapshot(env.ctx, day(0))).status).toBe("published");
  });

  it("is refused when it breaks its schema or its rules, though no parser read it", async () => {
    const env = setup();
    const unit = withMethodology(env.ctx, changed(env.ctx.methodology, { unit: "Tonnes" }));
    expect(await refused(env, runSnapshot(unit, day(0)), key(0))).toContain("metrics[0].unit");
    const m = env.ctx.methodology;
    const twice = { ...m, metrics: [...m.metrics, must(m.metrics[0])] };
    expect(
      await refused(env, runSnapshot(withMethodology(env.ctx, twice), day(0)), key(0)),
    ).toContain("is listed twice with the same dimensions");
  });

  it.each([
    [
      "its threshold_by has dimensions",
      (m: Methodology) => edited(m, CAP_TABLES, (x) => ({ ...x, dimensions: { region: "eu" } })),
      "threshold_by must name a metric listed once with no dimensions",
    ],
    [
      "its threshold_by is listed twice",
      (m: Methodology) => {
        const by = must(m.metrics.find((x) => x.key === CAP_TABLES));
        return { ...m, metrics: [...m.metrics, { ...by, dimensions: { region: "eu" } }] };
      },
      "threshold_by must name a metric listed once with no dimensions",
    ],
    [
      "its steps are not in order",
      (m: Methodology) =>
        edited(m, VALUATION, (x) => {
          const holdout = must(x.rule.large_change_holdout);
          const steps = [...holdout.steps].reverse();
          return { ...x, rule: { ...x.rule, large_change_holdout: { ...holdout, steps } } };
        }),
      "holdout steps must ascend by at_least",
    ],
  ])("is refused when a holdout would select the wrong step: %s", async (_why, edit, message) => {
    const env = setup();
    const bad = withMethodology(env.ctx, edit(env.ctx.methodology));
    expect(await refused(env, runSnapshot(bad, day(0)), key(0))).toContain(
      `${VALUATION}: ${message}`,
    );
  });

  it("is refused for its profile's rules when the host passes profiles", async () => {
    const env = setup();
    // An aggregation level the public aggregate profile does not allow.
    const bad = withMethodology(env.ctx, changed(env.ctx.methodology, { aggregation: "asset" }));
    const checked = { ...bad, config: { ...bad.config, profiles: bundledProfiles() } };
    expect(await refused(env, runSnapshot(checked, day(0)), key(0))).toContain(ONBOARDED);
    // A host that passes none runs as before.
    expect((await runSnapshot(bad, day(0))).status).toBe("published");
  });

  it("is refused for a bundled profile's rules, whatever profiles the host passes", async () => {
    const env = setup();
    const bundled = bundledProfiles();
    const equity = must(bundled.get("equity/0.1"));
    // The host's own copy of the bundled profile, in which the wrong unit is right.
    const own = {
      ...equity,
      metrics: equity.metrics.map((x) => (x.key === VALUATION ? { ...x, unit: "eur" } : x)),
    };
    const eur = withMethodology(
      env.ctx,
      edited(env.ctx.methodology, VALUATION, (x) => ({ ...x, unit: "eur" })),
    );
    const asset = withMethodology(env.ctx, changed(env.ctx.methodology, { aggregation: "asset" }));
    for (const profiles of [new Map(), new Map([["equity/0.1", own]])]) {
      const passing = (ctx: PublisherContext) => ({ ...ctx, config: { ...ctx.config, profiles } });
      expect(await refused(env, runSnapshot(passing(eur), day(0)), key(0))).toContain(
        `${VALUATION}: unit eur is not the profile's usd`,
      );
      expect(await refused(env, runSnapshot(passing(asset), day(0)), key(0))).toContain(
        "below the publisher level",
      );
    }
    // The host's copy applies as well: the file that follows the bundled one breaks it.
    const profiles = new Map([["equity/0.1", own]]);
    const both = { ...env.ctx, config: { ...env.ctx.config, profiles } };
    expect(await refused(env, runSnapshot(both, day(0)), key(0))).toContain(
      `${VALUATION}: unit usd is not the profile's eur`,
    );
  });

  it("is checked against a profile that only the host has", async () => {
    const env = setup();
    const equity = must(bundledProfiles().get("equity/0.1"));
    const metric = { ...must(equity.metrics[0]), key: "parts/made", unit: "count", dimensions: {} };
    const parts = { ...equity, profile: "parts", metrics: [metric] };
    const methodology = (unit: string) =>
      edited(env.ctx.methodology, ONBOARDED, (x) => ({
        ...x,
        key: "parts/made",
        profile: "parts/0.1",
        unit,
      }));
    const config = { ...env.ctx.config, profiles: new Map([["parts/0.1", parts]]) };
    const ctx = (unit: string) => ({ ...env.ctx, config, methodology: methodology(unit) });
    expect(await refused(env, runSnapshot(ctx("tonnes"), day(0)), key(0))).toContain(
      "parts/made: unit tonnes is not the profile's count",
    );
    expect((await runSnapshot(ctx("count"), day(0))).status).toBe("published");
  });

  it("is refused at the decide step when an item would fail a reader's checks", async () => {
    const env = setup();
    env.ctx.config.methodologyUrl = (name) => `methodology/${name}`;
    const error = await failure(runSnapshot(env.ctx, day(0)));
    expect(error).toBeInstanceOf(PublisherError);
    expect(error.message).toContain("evidence.methodology");
    expect(errorContext(error)).toEqual({ code: "refused", step: "decide" });
    expect(must(await env.store.loadSnapshot(key(0))).decide).toBeUndefined();
  });
});

describe("a correction while the newest day is not published", () => {
  it.each([
    [
      "anchored",
      (env: FeedEnv) => {
        env.ledger.loseNextReply = true;
      },
    ],
    [
      "archived",
      (env: FeedEnv) => {
        const { archive } = env.ctx.adapters;
        env.ctx.adapters.archive = {
          put: async (k, b, t) => {
            if (!k.includes("methodology")) throw new Error("socket hang up");
            return archive.put(k, b, t);
          },
        };
      },
    ],
  ])("waits until that day is finished (it was not %s)", async (_how, fail) => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    const { archive } = env.ctx.adapters;
    fail(env);
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("socket hang up");
    env.ctx.adapters.archive = archive;
    const error = await failure(runCorrection(env.ctx, day(0), [ONBOARDED]));
    expect(error).toBeInstanceOf(LogEntryHeldError);
    expect(error.message).toContain(`${day(1)} r1 is decided and not published`);
    expect(await env.store.loadSnapshot(key(0, 2))).toBeNull();
    await runSnapshot(env.ctx, day(1));
    expect((await runCorrection(env.ctx, day(0), [ONBOARDED])).status).toBe("published");
  });
});

describe("a correction while a day before the newest is not published", () => {
  it.each([
    ["with Store.incompleteDates", (store: MemoryStore): Store => store],
    [
      "without it",
      (store: MemoryStore): Store => {
        const { incompleteDates: _none, ...rest } = storeWith(store, {});
        return rest;
      },
    ],
  ])("waits until that day is finished (a store %s)", async (_how, storeOf) => {
    const env = setup();
    const { adapters } = env.ctx;
    adapters.store = storeOf(env.store);
    await runSnapshot(env.ctx, day(0));
    const { archive } = adapters;
    adapters.archive = {
      put: async (k, b, t) => {
        if (!k.includes("methodology")) throw new Error("socket hang up");
        return archive.put(k, b, t);
      },
    };
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("socket hang up");
    adapters.archive = archive;
    // The host goes on with the newest day only.
    expect((await runSnapshot(env.ctx, day(2))).status).toBe("published");
    const error = await failure(runCorrection(env.ctx, day(0), [ONBOARDED]));
    expect(error).toBeInstanceOf(LogEntryHeldError);
    expect(error.message).toContain(`${day(1)} r1 is decided and not published`);
    expect(await env.store.loadSnapshot(key(0, 2))).toBeNull();
    await runSnapshot(env.ctx, day(1));
    expect((await runCorrection(env.ctx, day(0), [ONBOARDED])).status).toBe("published");
  });
});

describe("a day after a correction whose reply was lost", () => {
  it("is not decided before the correction counts, so its held items repeat it", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    env.ledger.loseNextReply = true;
    await expect(runCorrection(env.ctx, day(0), [ONBOARDED])).rejects.toThrow("socket hang up");
    const error = await failure(runSnapshot(env.ctx, day(1)));
    expect(error).toBeInstanceOf(LogEntryHeldError);
    expect(errorContext(error)).toEqual({ code: "log_entry_held", step: "decide" });
    expect(must(await env.store.loadSnapshot(key(1))).decide).toBeUndefined();
    await runCorrection(env.ctx, day(0), [ONBOARDED]);
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
  });
});

describe("a mode or signing key changed after a submit whose reply was lost", () => {
  async function interrupted() {
    const env = setup();
    env.ledger.loseNextReply = true;
    await expect(runSnapshot(env.ctx, day(0))).rejects.toThrow("socket hang up");
    return env;
  }

  it("finishes the snapshot in the mode it was submitted in", async () => {
    const env = await interrupted();
    env.ctx.config.mode = "full";
    const { state } = await runSnapshot(env.ctx, day(0));
    expect(state.log?.mode).toBe("root");
    expect(state.anchor?.mode).toBe("root");
    expect(env.ledger.declarations).toHaveLength(1);
    // The next snapshot takes the new mode.
    expect((await runSnapshot(env.ctx, day(1))).state.anchor?.mode).toBe("full");
  });

  it("refuses another signer, naming the key to restore", async () => {
    const env = await interrupted();
    const { signer } = env.ctx.adapters;
    env.ctx.adapters.signer = ed25519SeedSigner("test-key-2", new Uint8Array(32).fill(9));
    const calls = env.ledger.calls;
    const error = await failure(runSnapshot(env.ctx, day(0)));
    expect(error).toBeInstanceOf(PublisherError);
    expect(error.message).toContain("submitted under signing key test-key-1");
    expect(errorContext(error)).toEqual({ code: "signing_key_mismatch", step: "anchor" });
    expect(env.ledger.calls).toBe(calls);
    env.ctx.adapters.signer = signer;
    expect((await runSnapshot(env.ctx, day(0))).status).toBe("published");
    expect(env.ledger.declarations).toHaveLength(1);
  });

  it("resumes a log step saved without them, as an earlier version did", async () => {
    const env = setup();
    env.ctx.adapters.store = storeWith(env.store, {
      saveStep: (k, step, output) => {
        const { mode: _m, signing_key_id: _k, ...rest } = output as Partial<LogOutput>;
        return env.store.saveStep(k, step, (step === "log" ? rest : output) as typeof output);
      },
    });
    env.ledger.loseNextReply = true;
    await expect(runSnapshot(env.ctx, day(0))).rejects.toThrow("socket hang up");
    env.ctx.adapters.store = env.store;
    const { state } = await runSnapshot(env.ctx, day(0));
    expect(state.log).not.toHaveProperty("mode");
    expect(state.anchor).toMatchObject({ mode: "root", signing_key_id: "test-key-1" });
  });
});

describe("a store restored from an old copy", () => {
  it("is refused before the day is computed, until the newest copy is back", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    const backup = env.store.export();
    await runSnapshot(env.ctx, day(1));
    const newest = env.store.export();

    env.store.restore(backup);
    const error = await failure(runSnapshot(env.ctx, day(1)));
    expect(error).toBeInstanceOf(StoreBehindLedgerError);
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(error.message).toContain("commits to 2 log entries and the store holds 1");
    expect(errorContext(error)).toEqual({ code: "store_behind_ledger", step: "compute" });
    expect(must(await env.store.loadSnapshot(key(1))).compute).toBeUndefined();

    env.store.restore(newest);
    expect((await runSnapshot(env.ctx, day(2))).status).toBe("published");
  });

  it("is refused when it is empty", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    env.store.restore(new MemoryStore().export());
    const error = await failure(runSnapshot(env.ctx, day(0)));
    expect(error).toBeInstanceOf(StoreBehindLedgerError);
    expect(error.message).toContain("the store is empty");
  });

  it("allows the ledger one ahead after a lost reply", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    env.ledger.loseNextReply = true;
    await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("socket hang up");
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
    expect((await runSnapshot(env.ctx, day(2))).status).toBe("published");
  });

  it("does not take a declaration outside the log for a newer head", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    const args = must(env.ledger.declarations[0]).args;
    const history = { size: "9", root: args.history.root, previous: "00another" };
    await env.ledger.createDeclaration({ ...args, history }, "by-hand");
    expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
  });

  it.each([
    ["kept", ["obs-a"]],
    ["set back", []],
  ])(
    "finds its head after a lost observer change beside such a declaration, observers %s",
    async (_how, observers) => {
      const env = setup();
      await runSnapshot(env.ctx, day(0));
      const args = must(env.ledger.declarations[0]).args;
      const history = { size: "9", root: args.history.root, previous: "00another" };
      await env.ledger.createDeclaration({ ...args, history }, "by-hand");
      env.ctx.config.observers = ["obs-a"];
      env.ledger.loseNextReply = true;
      await expect(runSnapshot(env.ctx, day(1))).rejects.toThrow("socket hang up");
      env.ctx.config.observers = observers;
      expect((await runSnapshot(env.ctx, day(1))).status).toBe("published");
      // The next day too, whose compute step checks the store again.
      expect((await runSnapshot(env.ctx, day(2))).status).toBe("published");
    },
  );

  it("names the declaration that is ahead", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    const backup = env.store.export();
    await runSnapshot(env.ctx, day(1));
    env.store.restore(backup);
    const error = await failure(runSnapshot(env.ctx, day(1)));
    expect(error.message).toContain(must(env.ledger.active()[0]).ref.contract_id);
  });

  it("computes and decides a day while the ledger is down, and reserves no entry", async () => {
    const env = setup();
    const inner = env.ledger;
    const down = async () => {
      throw new Error("ledger unavailable");
    };
    env.ctx.adapters.ledger = ledgerWith(inner, { activeDeclarations: down });
    const error = await failure(runSnapshot(env.ctx, day(0)));
    expect(error.message).toBe("ledger unavailable");
    expect(errorContext(error)).toEqual({ step: "log" });
    expect(must(await env.store.loadSnapshot(key(0))).decide).toBeDefined();
    expect(await env.store.loadLog(FEED)).toEqual([]);
    env.ctx.adapters.ledger = inner;
    expect((await runSnapshot(env.ctx, day(0))).status).toBe("published");
  });

  it("is not looked for with a ledger client that cannot list declarations", async () => {
    const env = setup();
    const { activeDeclarations: _none, ...partial } = ledgerWith(env.ledger, {});
    env.ctx.adapters.ledger = partial as typeof env.ctx.adapters.ledger;
    expect((await runSnapshot(env.ctx, day(0))).status).toBe("published");
  });
});

describe("a local clock that differs from the ledger's", () => {
  /** The feed with its own ledger clock, `seconds` behind the local one. */
  function skewed(seconds: number, reportsTime: boolean) {
    const env = setup();
    const ledgerClock = new ManualClock(env.clock.now());
    ledgerClock.advance(-seconds * 1000);
    const inner = new MemoryLedger(ledgerClock);
    env.ctx.adapters.ledger = reportsTime
      ? ledgerWith(inner, { now: async () => ledgerClock.now() })
      : inner;
    return { ...env, ledger: inner, ledgerClock };
  }

  it("is refused before the day is decided, and the day is retried", async () => {
    const env = skewed(3, true);
    const error = await failure(runSnapshot(env.ctx, day(0)));
    expect(error).toBeInstanceOf(ClockSkewError);
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(error.message).toContain("3.0 s ahead");
    expect(errorContext(error)).toEqual({ code: "clock_skew", step: "compute" });
    expect(must(await env.store.loadSnapshot(key(0))).compute).toBeUndefined();
    env.ledgerClock.advance(3_000);
    const done = await runSnapshot(env.ctx, day(0));
    expect(done.status).toBe("published");
    expect(done.warnings).toBeUndefined();
  });

  it.each([
    ["when the ledger tells the time", 0, "compute"],
    ["when it cannot at first", 1, "decide"],
  ])("leaves no value of a day that is not over, %s", async (_when, silent, step) => {
    const env = setup();
    const real = new ManualClock(`${day(0)}T20:30:00Z`);
    env.clock.set(`${day(1)}T00:30:00Z`);
    let asked = 0;
    env.ctx.adapters.ledger = ledgerWith(new MemoryLedger(real), {
      now: async () => (asked++ < silent ? null : real.now()),
    });
    // Like a query on a table that grows: 20 by now, 24 once the day is over.
    const { sources } = env.ctx.adapters;
    const name = must(env.ctx.methodology.metrics.find((m) => m.key === ONBOARDED)).source_key;
    const source = must(sources[name]);
    env.ctx.adapters.sources = {
      ...sources,
      [name]: {
        ...source,
        compute: async (request) => {
          const hours = (real.now().getTime() - Date.parse(`${day(0)}T00:00:00Z`)) / 3_600_000;
          return {
            ...(await source.compute(request)),
            value: String(Math.min(24, Math.floor(hours))),
          };
        },
      },
    };
    const error = await failure(runSnapshot(env.ctx, day(0)));
    expect(errorContext(error)).toEqual({ code: "clock_skew", step });
    real.set(`${day(1)}T00:30:00Z`);
    const { state } = await runSnapshot(env.ctx, day(0));
    expect(state.sign?.items.find((i) => i.metric === ONBOARDED)?.value).toBe("24");
  });

  it("is tolerated up to two seconds, and when the ledger cannot tell the time", async () => {
    expect((await runSnapshot(skewed(2, true).ctx, day(0))).status).toBe("published");
    for (const now of [
      async () => null,
      async () => new Date(Number.NaN),
      async () => {
        throw new Error("no Date header");
      },
    ]) {
      const env = setup();
      env.ctx.adapters.ledger = ledgerWith(env.ledger, { now });
      expect((await runSnapshot(env.ctx, day(0))).status).toBe("published");
    }
  });

  it("is reported when a released_at came after the record time", async () => {
    const env = skewed(3, false);
    const { status, warnings } = await runSnapshot(env.ctx, day(0));
    expect(status).toBe("published");
    expect(warnings).toHaveLength(1);
    const warning = must(warnings?.[0]);
    expect(warning).toBeInstanceOf(SnapshotWarning);
    expect(warning.code).toBe("released_after_record");
    // A finished snapshot is not reported again.
    expect((await runSnapshot(env.ctx, day(0))).warnings).toBeUndefined();
  });
});

describe("published_at", () => {
  const publishedAt = async (env: { store: MemoryStore }, k: SnapshotKey) =>
    must(await env.store.loadSnapshot(k)).publish?.published_at;

  it("never goes back, so a reader's cursor still finds the next day", async () => {
    const env = setup();
    const reader = MemoryFeedReader.fromStore(env.store, FEED);
    const later = "2028-01-01T00:00:00Z";
    env.clock.set("2027-01-01T00:36:00Z");
    await runSnapshot(env.ctx, day(0));
    const cursor = must((await reader.itemsAfter(FEED, null, 100, later)).at(-1)).position;

    // The clock was five minutes fast; it is corrected.
    env.clock.set("2027-01-01T00:31:00Z");
    const { warnings } = await runSnapshot(env.ctx, day(1));
    expect(await publishedAt(env, key(1))).toBe("2027-01-01T00:36:00Z");
    expect(warnings?.map((w) => w.code)).toEqual(["published_at_moved"]);
    const next = await reader.itemsAfter(FEED, cursor, 100, later);
    expect(next.length).toBeGreaterThan(0);
    expect(new Set(next.map((i) => i.position.date))).toEqual(new Set([day(1)]));
  });

  it("moves a second on for a correction that would sort before the newest day", async () => {
    const env = setup();
    await runThrough(env.ctx, day(2));
    const newest = must(await publishedAt(env, key(2)));
    const { warnings } = await runCorrection(env.ctx, day(0), [ONBOARDED]);
    expect(Date.parse(must(await publishedAt(env, key(0, 2))))).toBe(Date.parse(newest) + 1000);
    // A second is not worth a warning.
    expect(warnings).toBeUndefined();
    // The day after the correction follows it, not only the newest day.
    env.clock.advance(-30_000);
    await runSnapshot(env.ctx, day(3));
    expect(Date.parse(must(await publishedAt(env, key(3))))).toBe(Date.parse(newest) + 1000);
  });

  it.each([1, 9])(
    "follows a correction published after %i days that entered the log later",
    async (days) => {
      const env = setup();
      await runThrough(env.ctx, day(1));
      const { archive } = env.ctx.adapters;
      env.ctx.adapters.archive = {
        put: async (k, b, t) => {
          if (k.endsWith("r2.json")) throw new Error("archive unavailable");
          return archive.put(k, b, t);
        },
      };
      await expect(runCorrection(env.ctx, day(0), [ONBOARDED])).rejects.toThrow("archive");
      for (let n = 2; n < 2 + days; n++) await runSnapshot(env.ctx, day(n));
      env.ctx.adapters.archive = archive;
      env.clock.advance(3_600_000);
      await runCorrection(env.ctx, day(0), [ONBOARDED]);
      const corrected = await publishedAt(env, key(0, 2));
      env.clock.advance(-1_800_000);
      await runSnapshot(env.ctx, day(2 + days));
      expect(await publishedAt(env, key(2 + days))).toBe(corrected);
    },
  );

  it("is the clock's time otherwise", async () => {
    const env = setup();
    await runSnapshot(env.ctx, day(0));
    env.clock.advance(60_000);
    expect((await runSnapshot(env.ctx, day(1))).warnings).toBeUndefined();
    expect(await publishedAt(env, key(1))).toBe("2027-01-01T00:32:00Z");
  });
});

describe("loggedDaysFirst", () => {
  /** A store with these days in its log, in this order; those in `open` are not published. */
  function logOf(days: readonly string[], open: readonly string[], tellsIncomplete: boolean) {
    const loadSnapshot = vi.fn(async (key: SnapshotKey) =>
      days.includes(key.date) ? { key, ...(open.includes(key.date) ? {} : { publish: {} }) } : null,
    );
    const store = {
      loadLog: async () =>
        days.map((date) => ({ key: { feed_id: "small", date, revision: 1 }, contract_id: null })),
      latestDecidedDate: async () => [...days].sort().at(-1) ?? null,
      loadSnapshot,
      ...(tellsIncomplete
        ? {
            // With days that were never decided, as a store may give them.
            incompleteDates: async (_: string, from: string, through: string) =>
              Array.from({ length: daysBetween(from, through) + 1 }, (_, i) =>
                addDays(from, i),
              ).filter((d) => !days.includes(d) || open.includes(d)),
          }
        : {}),
    };
    return { store: store as unknown as Store, loadSnapshot };
  }
  const day = (i: number) => addDays("2026-12-01", i);
  const range = (n: number) => Array.from({ length: n }, (_, i) => day(i));

  describe.each([true, false])("on a store that tells the incomplete days: %s", (tells) => {
    it("leaves a day its turn that a published one went past", async () => {
      const { store } = logOf(range(3), [day(0), day(2)], tells);
      const dates = tells ? [day(0), day(2)] : range(3);
      const first = await loggedDaysFirst(store, "small", dates, day(2));
      expect(first.indexOf(day(2))).toBeLessThan(first.indexOf(day(0)));
    });

    it("puts a logged day that a published one went past before a day that was left out", async () => {
      const { store } = logOf([day(0), day(2), day(3)], [day(2)], tells);
      const first = await loggedDaysFirst(store, "small", [day(1), day(2)], day(3));
      // A store that does not tell keeps the order of the days.
      expect(first).toEqual(tells ? [day(2), day(1)] : [day(1), day(2)]);
    });

    it("finds a day after the last one asked for, however many are logged after it", async () => {
      const { store } = logOf(range(30), [day(5)], tells);
      expect(await loggedDaysFirst(store, "small", [], day(2))).toEqual([day(5)]);
    });

    it("reads one snapshot at most when all are published", async () => {
      const { store, loadSnapshot } = logOf(range(30), [], tells);
      expect(await loggedDaysFirst(store, "small", [], day(29))).toEqual([]);
      expect(loadSnapshot.mock.calls.length).toBeLessThanOrEqual(1);
    });
  });
});
