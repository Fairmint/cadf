/** How the publisher asks a source: what it is told, how long it may take, and what a failure says. */
import { describe, expect, it, vi } from "vitest";
import {
  type ComputeRequest,
  dailySumSource,
  errorContext,
  fixtureSource,
  type LookupSeries,
  MemoryStore,
  type Methodology,
  type MetricSource,
  PublisherError,
  RunStoppedError,
  runSnapshot,
  runThrough,
  SourceInputMissingError,
  SourceNotReadyError,
  SourceTimeoutError,
} from "../../src/publisher/index.js";
import {
  EXAMPLE_ASSET,
  exampleMethodology,
  FEED_START,
  type FeedEnv,
  feedEnv,
} from "../helpers/feed.js";
import { addDays } from "../helpers/time.js";

const ISSUERS = "example.com/issuers_count";
const KEY = { feed_id: "example-equity", as_of: FEED_START, revision: 1 };

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

/** The example feed with another source for the companies count. */
function withSource(compute: MetricSource["compute"]): FeedEnv {
  const env = feedEnv(new MemoryStore());
  env.ctx.adapters.sources = {
    ...env.ctx.adapters.sources,
    "example.issuers": { kinds: ["point"], compute },
  };
  return env;
}

async function failure(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the run to fail");
}

const SERIES = `${ISSUERS}:${EXAMPLE_ASSET}`;
const AT = { source: "example.issuers", series: SERIES, step: "compute" };

const ASSET = { id_scheme: "registry-scoped", id: "example:one" };

describe("a request", () => {
  /** The example's flow and one of its points, each split by currency. */
  function split(): Methodology {
    const m = exampleMethodology();
    const flow = must(m.metrics.find((x) => x.kind === "flow"));
    const point = must(m.metrics.find((x) => x.key === ISSUERS));
    const metrics = [flow, point].flatMap((x) =>
      ["eur", "usd"].map((currency) => ({
        ...x,
        series_start: addDays(FEED_START, -1),
        dimensions: { currency },
        source_key: x.kind === "flow" ? "flows" : "points",
      })),
    );
    const asset = { ...flow.asset, id: "eur-only" };
    return { ...m, metrics: metrics.map((x, i) => (i === 0 ? { ...x, asset } : x)) };
  }

  it("says which dimensions and asset it is for, in copies a source cannot change", async () => {
    const methodology = split();
    const env = feedEnv(new MemoryStore(), { methodology });
    const seen: ComputeRequest[] = [];
    const inner = {
      points: fixtureSource((_k, _d, _p, { dimensions }) =>
        dimensions.currency === "eur" ? "1" : "2",
      ),
      flows: dailySumSource((_k, _d, _p, { dimensions }) =>
        dimensions.currency === "eur" ? "10" : "20",
      ),
    };
    const spy = (source: MetricSource): MetricSource => ({
      kinds: source.kinds,
      compute: (request) => {
        seen.push(request);
        return source.compute(request);
      },
    });
    env.ctx.adapters.sources = { points: spy(inner.points), flows: spy(inner.flows) };
    const { state } = await runSnapshot(env.ctx, FEED_START);
    const values = state.decide?.items.map((i) => [i.metric, i.dimensions.currency, i.value]);
    expect(values).toEqual([
      [must(methodology.metrics[0]).key, "eur", "10"],
      [must(methodology.metrics[1]).key, "usd", "20"],
      [ISSUERS, "eur", "1"],
      [ISSUERS, "usd", "2"],
    ]);
    expect(seen.map((r) => r.asset.id)).toEqual([
      "eur-only",
      methodology.metrics[1]?.asset.id,
      methodology.metrics[2]?.asset.id,
      methodology.metrics[3]?.asset.id,
    ]);
    for (const r of seen) {
      expect(Object.isFrozen(r.dimensions) && Object.isFrozen(r.asset)).toBe(true);
      expect(r.metric_key).not.toContain(":");
      expect(r.signal).toBeUndefined();
    }
    expect(seen[0]?.asset).not.toBe(must(methodology.metrics[0]).asset);
    // The inputs a reviewer reads name the series, so the two are told apart.
    const inputs = state.compute?.values.flatMap((v) => v.input_hashes.map((h) => h.input));
    expect(new Set(inputs).size).toBe(4);
    expect(inputs?.[0]).toContain(":currency=eur@");
  });

  it("built by hand without dimensions still works", async () => {
    const got: LookupSeries[] = [];
    const source = fixtureSource((_k, _d, _p, series) => {
      got.push(series);
      return "3";
    });
    const value = await source.compute({
      kind: "point",
      metric_key: "a/b",
      asset: ASSET,
      cutoff: new Date("2026-06-02T00:00:00Z"),
      params: {},
    });
    expect(got).toEqual([{ dimensions: {}, asset: ASSET }]);
    expect(value?.input_hashes[0]?.input).toBe(
      "fixture:a/b:registry-scoped/example%3Aone@2026-06-02T00:00:00Z",
    );
  });
});

describe("a malformed answer", () => {
  const good = (request: ComputeRequest) => ({
    metric_key: request.metric_key,
    cutoff: request.kind === "point" ? request.cutoff.toISOString() : "",
    value: "1",
    input_hashes: [],
  });

  it.each<[string, (request: ComputeRequest) => unknown, RegExp]>([
    ["nothing", () => undefined, /returned undefined, not an object with metric_key/],
    ["a list", () => [], /returned a list, not an object/],
    ["a number as value", (r) => ({ ...good(r), value: 1 }), /non-decimal value/],
    [
      "no input_hashes",
      (r) => ({ ...good(r), input_hashes: undefined }),
      /returned no input_hashes list/,
    ],
    ["a broken hash", (r) => ({ ...good(r), input_hashes: [null] }), /malformed input hash/],
    [
      "contributions that are no list",
      (r) => ({ ...good(r), contributions: {} }),
      /contributions that are not a list/,
    ],
    [
      "a contribution that is no object",
      (r) => ({ ...good(r), contributions: ["1"] }),
      /contribution that is not an object/,
    ],
    ["another metric", (r) => ({ ...good(r), metric_key: "a/b" }), /returned metric a\/b/],
  ])("%s is refused in words, naming the source and series", async (_what, answer, message) => {
    const env = withSource(async (r) => answer(r) as never);
    const error = await failure(runSnapshot(env.ctx, FEED_START));
    expect(error).toBeInstanceOf(PublisherError);
    expect(error.message).toMatch(message);
    expect(error.message).toContain(`source example.issuers for ${ISSUERS}`);
    expect(errorContext(error)).toEqual({ code: "source_answer_invalid", ...AT });
  });
});

describe("a source with no value to give", () => {
  it("holds its metric at its last release, and the others go on", async () => {
    const env = feedEnv(new MemoryStore());
    const { sources } = env.ctx.adapters;
    await runSnapshot(env.ctx, FEED_START);
    env.ctx.adapters.sources = {
      ...sources,
      "example.issuers": { kinds: ["point"], compute: async () => null },
      "example.share_issuances": { kinds: ["flow"], compute: async () => null },
    };
    const next = addDays(FEED_START, 1);
    const { state, status } = await runSnapshot(env.ctx, next);
    expect(status).toBe("published");
    const released = Object.fromEntries(
      (state.sign?.items ?? []).map((i) => [i.metric, i.release.value_as_of]),
    );
    expect(released[ISSUERS]).toBe(FEED_START);
    expect(released["example.com/registers_count"]).toBe(next);
    const decision = state.decide?.decisions.find((d) => d.metric_key === SERIES);
    expect(decision).toMatchObject({ action: "hold", outcomes: ["no_value"] });
    // Once the source has it, the next snapshot releases it.
    env.ctx.adapters.sources = sources;
    const later = await runSnapshot(env.ctx, addDays(FEED_START, 2));
    const issuers = later.state.sign?.items.find((i) => i.metric === ISSUERS);
    expect(issuers?.release.value_as_of).toBe(addDays(FEED_START, 2));
  });

  it("leaves a metric never released out of the snapshot", async () => {
    const env = withSource(async () => null);
    const { state, status } = await runSnapshot(env.ctx, FEED_START);
    expect(status).toBe("published");
    expect(state.sign?.items.length).toBeGreaterThan(0);
    expect(state.sign?.items.some((i) => i.metric === ISSUERS)).toBe(false);
  });
});

describe("a source that throws", () => {
  class HostError extends Error {}

  it.each<[string, () => unknown, string]>([
    ["its own error", () => new HostError("relation supply"), "source_failed"],
    ["not ready", () => new SourceNotReadyError("later"), "source_not_ready"],
    ["never ready", () => new SourceInputMissingError("never"), "source_input_missing"],
    [
      "an error with a code of its own",
      () => Object.assign(new HostError("x"), { code: "co-1" }),
      "source_failed",
    ],
  ])("%s: the same error comes out, with its source and series", async (_what, make, code) => {
    const thrown = make();
    const env = withSource(async () => {
      throw thrown;
    });
    const members = JSON.stringify(thrown);
    const error = await failure(runSnapshot(env.ctx, FEED_START));
    expect(error).toBe(thrown);
    expect(errorContext(error)).toEqual({ code, ...AT });
    // Nothing a logger or a comparison would see was added.
    expect(JSON.stringify(error)).toBe(members);
  });

  it("a frozen error or a string comes out as it is", async () => {
    for (const thrown of [Object.freeze(new Error("frozen")), "plain"]) {
      const env = withSource(async () => {
        throw thrown;
      });
      const error = await failure(runSnapshot(env.ctx, FEED_START));
      expect(error).toBe(thrown);
      expect(errorContext(error)).toEqual({});
    }
  });
});

describe("a source that does not answer", () => {
  it("fails the day after sourceTimeoutMs, is told to stop, and is asked again", async () => {
    let signal: AbortSignal | undefined;
    let hang = true;
    const answer = fixtureSource(() => "5");
    const env = withSource((request) => {
      if (!hang) return answer.compute(request);
      signal = request.signal;
      return new Promise(() => {});
    });
    env.ctx.config.sourceTimeoutMs = 5;
    const error = await failure(runSnapshot(env.ctx, FEED_START));
    expect(error).toBeInstanceOf(SourceTimeoutError);
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(error.message).toBe(`source example.issuers for ${SERIES} did not answer in 5 ms`);
    expect(errorContext(error)).toEqual({ code: "source_timeout", ...AT });
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBe(error);
    hang = false;
    expect((await runSnapshot(env.ctx, FEED_START)).status).toBe("published");
  });

  it("may reject after it was given up on without an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const env = withSource(
        (request) =>
          new Promise((_resolve, reject) => {
            request.signal?.addEventListener("abort", () =>
              setTimeout(() => reject(new Error("too late")), 1),
            );
          }),
      );
      env.ctx.config.sourceTimeoutMs = 2;
      expect(await failure(runSnapshot(env.ctx, FEED_START))).toBeInstanceOf(SourceTimeoutError);
      await new Promise((done) => setTimeout(done, 15));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it.each([0, -1, Number.NaN, 2 ** 31])("refuses a sourceTimeoutMs of %d", async (ms) => {
    const env = feedEnv(new MemoryStore());
    env.ctx.config.sourceTimeoutMs = ms;
    const error = await failure(runSnapshot(env.ctx, FEED_START));
    expect(errorContext(error)).toEqual({ code: "config_invalid", step: "compute" });
  });
});

describe("a run asked to stop", () => {
  it("stops before the next step, waits for a submit, and resumes", async () => {
    const env = feedEnv(new MemoryStore());
    const stop = new AbortController();
    const create = env.ledger.createDeclaration.bind(env.ledger);
    env.ledger.createDeclaration = async (...args) => {
      stop.abort();
      return create(...args);
    };
    const ctx = { ...env.ctx, signal: stop.signal };
    const error = await failure(runThrough(ctx, addDays(FEED_START, 3)));
    expect(error).toBeInstanceOf(RunStoppedError);
    // The submit was finished and saved; nothing after it began.
    const state = must(await env.ctx.adapters.store.loadSnapshot(KEY));
    expect(state.anchor).toBeDefined();
    expect(state.sign).toBeUndefined();
    expect(env.ledger.declarations).toHaveLength(1);
    expect((await runSnapshot(env.ctx, FEED_START)).status).toBe("published");
    expect(env.ledger.declarations).toHaveLength(1);
  });

  it("gives up waiting for a source", async () => {
    const stop = new AbortController();
    const env = withSource(() => {
      queueMicrotask(() => stop.abort());
      return new Promise(() => {});
    });
    const error = await failure(runSnapshot({ ...env.ctx, signal: stop.signal }, FEED_START));
    expect(error).toBeInstanceOf(RunStoppedError);
  });

  it("starts nothing when it was stopped before", async () => {
    const compute = vi.fn();
    const env = withSource(compute);
    const signal = AbortSignal.abort();
    expect(await failure(runSnapshot({ ...env.ctx, signal }, FEED_START))).toBeInstanceOf(
      RunStoppedError,
    );
    expect(compute).not.toHaveBeenCalled();
  });
});
