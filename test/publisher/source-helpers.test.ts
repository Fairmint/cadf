import { describe, expect, it } from "vitest";
import { canonicalize, sha256Hex, utf8 } from "../../src/core/index.js";
import {
  boundedIntParam,
  cutoffIso,
  enumParam,
  hashInput,
  lazySource,
  type MetricSource,
  onlyParams,
  periodLabel,
  requiredParam,
  SourceInputMissingError,
  SourceNotReadyError,
  stringListParam,
} from "../../src/publisher/index.js";
import { addDays, dateOfCutoff, dayCutoff } from "../../src/rules/index.js";

describe("source helpers", () => {
  it("hashes an input over its canonical JSON", () => {
    expect(hashInput("rows", { b: "2", a: ["1"] })).toEqual({
      input: "rows",
      sha256: sha256Hex(utf8(canonicalize({ a: ["1"], b: "2" }))),
    });
  });

  it("writes the cutoff with no fractional seconds", () => {
    expect(cutoffIso(new Date("2026-12-02T00:00:00.000Z"))).toBe("2026-12-02T00:00:00Z");
  });

  it("dateOfCutoff is the value date of a midnight cutoff", () => {
    // The day before a midnight cutoff, as publishers computed it before this kit.
    const valueDateOf = (cutoff: Date) => new Date(cutoff.getTime() - 1).toISOString().slice(0, 10);
    for (let i = 0; i < 800; i++) {
      const date = addDays("2025-12-25", i);
      const cutoff = dayCutoff(date);
      expect(dateOfCutoff(cutoff)).toBe(date);
      expect(valueDateOf(cutoff)).toBe(date);
    }
  });

  it("reads parameters strictly", () => {
    const params = { series: "b", list: ["x"], hours: "12", bad: "07" };
    expect(enumParam(params, "series", ["a", "b"])).toBe("b");
    expect(enumParam({}, "series", ["a", "b"])).toBe("a");
    expect(() => enumParam(params, "series", ["a"])).toThrow(
      "source_params.series must be one of a",
    );
    expect(stringListParam(params, "list", [])).toEqual(["x"]);
    expect(stringListParam({}, "list", ["d"])).toEqual(["d"]);
    expect(() => stringListParam(params, "series", [])).toThrow(
      "source_params.series must be a list of strings",
    );
    expect(() => onlyParams(params, ["series"], "example.source")).toThrow(
      "example.source: unknown source_params.list",
    );
    expect(requiredParam(params, "series", "example.source")).toBe("b");
    expect(() => requiredParam({}, "series", "example.source")).toThrow(
      "example.source: source_params.series is required",
    );
    const hours = { min: 1, max: 99, unit: "hours" };
    expect(boundedIntParam(params, "hours", hours)).toBe(12);
    expect(boundedIntParam({}, "hours", { ...hours, fallback: 3 })).toBe(3);
    for (const raw of ["0", "100", "07", "1.5", "", "x"]) {
      expect(() => boundedIntParam({ hours: raw }, "hours", hours)).toThrow(
        "source_params.hours must be a whole number of hours, 1 to 99",
      );
    }
    expect(() => boundedIntParam({}, "n", { min: 0, max: 5 })).toThrow(
      "source_params.n must be a whole number, 0 to 5",
    );
  });

  it("builds a lazy source once and retries a failed load", async () => {
    let loads = 0;
    const inner: MetricSource = {
      kinds: ["point"],
      compute: async (request) => ({
        metric_key: request.metric_key,
        cutoff: request.kind === "point" ? cutoffIso(request.cutoff) : "",
        value: "1",
        input_hashes: [],
      }),
    };
    const source = lazySource(["point"], async () => {
      loads++;
      if (loads === 1) throw new SourceNotReadyError("connection refused");
      return inner;
    });
    // The kinds are known before the source loads.
    expect(source.kinds).toEqual(["point"]);
    expect(loads).toBe(0);
    const request = {
      kind: "point" as const,
      metric_key: "k",
      cutoff: dayCutoff("2026-06-01"),
      params: {},
    };
    await expect(source.compute(request)).rejects.toBeInstanceOf(SourceNotReadyError);
    await Promise.all([source.compute(request), source.compute(request)]);
    expect(await source.compute(request)).toMatchObject({ value: "1" });
    expect(loads).toBe(2);
  });

  it("refuses a lazy source whose loaded source computes other kinds", async () => {
    const flowOnly: MetricSource = {
      kinds: ["flow"],
      compute: async () => {
        throw new Error("never called");
      },
    };
    let loads = 0;
    const source = lazySource(["point"], async () => {
      loads++;
      return flowOnly;
    });
    const request = {
      kind: "point" as const,
      metric_key: "k",
      cutoff: dayCutoff("2026-06-01"),
      params: {},
    };
    await expect(source.compute(request)).rejects.toThrow(
      "lazySource: the loaded source computes flow, not point",
    );
    // A refused load is not kept: the next call loads again (and is refused again).
    await expect(source.compute(request)).rejects.toThrow(/computes flow, not point/);
    expect(loads).toBe(2);
  });

  it("labels a period as an ISO 8601 interval, and refuses one off the day grid", () => {
    const period = {
      start: new Date("2026-12-01T00:00:00Z"),
      end: new Date("2026-12-04T00:00:00Z"),
    };
    expect(periodLabel(period)).toBe("2026-12-01T00:00:00Z/2026-12-04T00:00:00Z");
    expect(() => periodLabel({ ...period, end: new Date("2026-12-04T06:00:00Z") })).toThrow(
      "period boundary 2026-12-04T06:00:00.000Z is not a UTC midnight",
    );
    expect(() => periodLabel({ ...period, start: new Date("2026-12-01T00:00:00.500Z") })).toThrow(
      /is not a UTC midnight/,
    );
    expect(() => periodLabel({ start: period.end, end: period.start })).toThrow(
      "period 2026-12-04T00:00:00Z/2026-12-01T00:00:00Z is empty or reversed",
    );
  });

  it("names its errors so subclasses stay recognizable", () => {
    class ExampleHistoryMissing extends SourceInputMissingError {}
    const e = new ExampleHistoryMissing("history starts later");
    expect(e).toBeInstanceOf(SourceInputMissingError);
    expect(e).not.toBeInstanceOf(SourceNotReadyError);
    expect(new SourceNotReadyError("x").name).toBe("SourceNotReadyError");
  });

  it("recognizes a SourceNotReadyError by its brand, from any copy of the package", () => {
    class ExampleNotReady extends SourceNotReadyError {}
    expect(SourceNotReadyError.is(new SourceNotReadyError("x"))).toBe(true);
    expect(SourceNotReadyError.is(new ExampleNotReady("x"))).toBe(true);
    // What a second copy of the class looks like: same brand, unrelated prototype chain.
    class OtherCopyNotReady extends Error {
      constructor(message: string) {
        super(message);
        (this as Record<symbol, unknown>)[Symbol.for("cadf.SourceNotReady")] = true;
      }
    }
    const other = new OtherCopyNotReady("x");
    expect(other).not.toBeInstanceOf(SourceNotReadyError);
    expect(SourceNotReadyError.is(other)).toBe(true);
    for (const v of [new Error("x"), new SourceInputMissingError("x"), null, undefined, "x", {}])
      expect(SourceNotReadyError.is(v)).toBe(false);
    expect(SourceNotReadyError.is({ [Symbol.for("cadf.SourceNotReady")]: "yes" })).toBe(false);
  });
});
