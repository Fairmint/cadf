import { describe, expect, it } from "vitest";
import type {
  Contribution,
  MethodologyMetric,
  PreviousRelease,
  ReleaseRule,
} from "../src/publisher/types.js";
import { decAbs, decAdd } from "../src/rules/decimal.js";
import {
  addDuration,
  addSeconds,
  countContributors,
  decCmp,
  decideMetric,
  decisionReport,
  decMul,
  decRoundDown,
  decSub,
  decSum,
  durationSeconds,
  findSeries,
  holdoutThreshold,
  isDecimal,
  isInstant,
  isScheduled,
  latestScheduled,
  nextReleaseAt,
  nextScheduled,
  normalizeDecimal,
  previewNextRelease,
  type RuleInput,
  scheduledBetween,
  secondsBetween,
  seriesKey,
  suppressionString,
  valueInstant,
} from "../src/rules/index.js";
import { countScheduled } from "../src/rules/schedule.js";

const M = 1_000_000;
const usd = (millions: number) => String(millions * M);

const totalRule = (over: Partial<ReleaseRule> = {}): ReleaseRule => ({
  schedule: { every: "P3M", from: "2026-01-01T00:00:00Z" },
  round_down: "100000000",
  never_decrease: true,
  large_change_holdout: {
    threshold_by: "test/registers_count",
    steps: [
      { at_least: "0", threshold: "90000000" },
      { at_least: "500", threshold: "130000000" },
      { at_least: "2000", threshold: "330000000" },
    ],
    exempt: ["public", "agreed"],
  },
  max_share: "0.3",
  ...over,
});

const metric = (rule: ReleaseRule, over: Partial<MethodologyMetric> = {}): MethodologyMetric => ({
  key: "test/total_usd",
  kind: "point",
  unit: "usd",
  profile: "equity-aggregate/0.1",
  source_key: "fixture",
  source_params: {},
  description: "",
  dimensions: {},
  asset: { id_scheme: "registry-scoped", id: "example:one" },
  aggregation: "publisher",
  tags: [],
  rule,
  ...over,
});

const ten = (): Contribution[] =>
  Array.from({ length: 10 }, (_, i) => ({
    contributor_id: `c${String(i).padStart(2, "0")}`,
    value: usd(100),
    disclosure: null,
  }));

const previous = (counted: Contribution[], published: string): PreviousRelease => ({
  metric_key: "test/total_usd",
  as_of: "2026-10-01T00:00:00Z",
  published_value: published,
  value_as_of: "2026-10-01T00:00:00Z",
  released_at: "2026-10-01T00:31:00Z",
  counted,
});

const input = (
  contributions: Contribution[] | undefined,
  over: Partial<RuleInput> = {},
): RuleInput => ({
  metric: metric(totalRule()),
  frozen: false,
  asOf: "2027-01-01T00:00:00Z",
  value: {
    metric_key: "test/total_usd",
    cutoff: "2027-01-01T00:00:00Z",
    value: contributions
      ? String(contributions.reduce((s, c) => s + Number(c.value), 0))
      : usd(1000),
    ...(contributions ? { contributions } : {}),
    input_hashes: [],
  },
  thresholdByValue: "100",
  previous: previous(ten(), usd(1000)),
  releasedAt: "2027-01-01T00:31:00Z",
  ...over,
});

const set = (
  cs: Contribution[],
  id: string,
  value: string,
  disclosure: Contribution["disclosure"] = null,
) => {
  const out = cs.filter((c) => c.contributor_id !== id);
  out.push({ contributor_id: id, value, disclosure });
  return out;
};

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

describe("instants and durations", () => {
  it("takes real UTC instants in whole seconds only", () => {
    expect(isInstant("2028-02-29T23:59:59Z")).toBe(true);
    for (const text of [
      "2027-02-29T00:00:00Z",
      "2027-01-01T24:00:00Z",
      "2027-01-01T00:00:00.5Z",
      "2027-01-01T00:00:00+00:00",
      "2027-01-01",
      "",
    ]) {
      expect(isInstant(text)).toBe(false);
      expect(() => addSeconds(text, 1)).toThrow(/not a UTC instant in whole seconds/);
    }
  });

  it.each([
    ["PT1S", 1],
    ["PT90S", 90],
    ["PT15M", 900],
    ["PT1H", 3600],
    ["P1D", 86_400],
    ["P2W", 1_209_600],
  ])("%s is %i seconds", (duration, seconds) => {
    expect(durationSeconds(duration)).toBe(seconds);
  });

  it.each(["P1M", "P1Y", "P0D", "PT0H", "P1DT1H", "1D", "P-1D", "p1d", "P1.5D", ""])(
    "%j is not a fixed duration",
    (text) => {
      expect(() => durationSeconds(text)).toThrow(/not a fixed duration/);
    },
  );

  it("counts across leap days and year ends, in both directions", () => {
    expect(addDuration("2028-02-28T00:00:00Z", "P2D")).toBe("2028-03-01T00:00:00Z");
    expect(addSeconds("2027-01-01T00:00:00Z", -1)).toBe("2026-12-31T23:59:59Z");
    expect(secondsBetween("2028-01-01T00:00:00Z", "2029-01-01T00:00:00Z")).toBe(366 * 86_400);
    expect(secondsBetween("2027-01-01T00:00:01Z", "2027-01-01T00:00:00Z")).toBe(-1);
  });
});

describe("schedules", () => {
  const quarterly = { every: "P3M", from: "2026-01-01T00:00:00Z" };
  const hourly = { every: "PT1H", from: "2027-01-01T00:30:00Z" };

  it("a quarter runs from one quarter's start to the next", () => {
    expect(scheduledBetween(quarterly, "2026-02-01T00:00:00Z", "2027-04-01T00:00:00Z")).toEqual([
      "2026-04-01T00:00:00Z",
      "2026-07-01T00:00:00Z",
      "2026-10-01T00:00:00Z",
      "2027-01-01T00:00:00Z",
      "2027-04-01T00:00:00Z",
    ]);
    expect(isScheduled(quarterly, "2027-01-01T00:00:00Z")).toBe(true);
    expect(isScheduled(quarterly, "2027-01-01T00:00:01Z")).toBe(false);
    expect(nextScheduled(quarterly, "2027-01-01T00:00:00Z")).toBe("2027-04-01T00:00:00Z");
  });

  it("runs at any interval, from any instant", () => {
    expect(latestScheduled(hourly, "2027-01-01T05:29:59Z")).toBe("2027-01-01T04:30:00Z");
    expect(nextScheduled(hourly, "2027-01-01T05:30:00Z")).toBe("2027-01-01T06:30:00Z");
    const fortnightly = { every: "P2W", from: "2027-01-04T17:00:00Z" };
    expect(nextScheduled(fortnightly, "2027-01-05T00:00:00Z")).toBe("2027-01-18T17:00:00Z");
  });

  it("has nothing before its first instant", () => {
    expect(latestScheduled(hourly, "2027-01-01T00:29:59Z")).toBeNull();
    expect(isScheduled(hourly, "2026-12-31T23:30:00Z")).toBe(false);
    expect(nextScheduled(hourly, "2020-01-01T00:00:00Z")).toBe(hourly.from);
    expect(scheduledBetween(hourly, "2020-01-01T00:00:00Z", hourly.from)).toEqual([hourly.from]);
  });

  it("counts what it would list, a year of seconds included", () => {
    const monthly = { every: "P1M", from: "2027-12-31T18:00:00Z" };
    for (const [schedule, first, last] of [
      [quarterly, "2026-02-01T00:00:00Z", "2027-04-01T00:00:00Z"],
      [quarterly, "2026-04-01T00:00:00Z", "2027-03-31T23:59:59Z"],
      [quarterly, "2020-01-01T00:00:00Z", "2025-12-31T23:59:59Z"],
      [quarterly, "2027-04-01T00:00:01Z", "2027-04-01T00:00:00Z"],
      [monthly, "2028-02-29T18:00:01Z", "2028-04-30T18:00:00Z"],
    ] as const)
      expect(countScheduled(schedule, first, last)).toBe(
        scheduledBetween(schedule, first, last).length,
      );
    const everySecond = { every: "PT1S", from: "2027-01-01T00:00:00Z" };
    expect(countScheduled(everySecond, everySecond.from, "2027-12-31T23:59:59Z")).toBe(31_536_000);
  });

  it("clamps a day the month does not have, and comes back to it", () => {
    const monthly = { every: "P1M", from: "2027-12-31T18:00:00Z" };
    expect(scheduledBetween(monthly, monthly.from, "2028-05-01T00:00:00Z")).toEqual([
      "2027-12-31T18:00:00Z",
      "2028-01-31T18:00:00Z",
      "2028-02-29T18:00:00Z",
      "2028-03-31T18:00:00Z",
      "2028-04-30T18:00:00Z",
    ]);
    const yearly = { every: "P1Y", from: "2028-02-29T00:00:00Z" };
    expect(nextScheduled(yearly, "2028-02-29T00:00:00Z")).toBe("2029-02-28T00:00:00Z");
    expect(isScheduled(yearly, "2032-02-29T00:00:00Z")).toBe(true);
  });

  it("names the value a snapshot can release, and when the next can come", () => {
    const rule = { schedule: quarterly, lag: "P2D" };
    expect(valueInstant(rule, "2027-01-02T23:59:59Z")).toBe("2026-10-01T00:00:00Z");
    expect(valueInstant(rule, "2027-01-03T00:00:00Z")).toBe("2027-01-01T00:00:00Z");
    expect(nextReleaseAt(rule, "2027-01-02T00:00:00Z")).toBe("2027-01-03T00:00:00Z");
    expect(nextReleaseAt(rule, "2027-01-03T00:00:00Z")).toBe("2027-04-03T00:00:00Z");
    expect(valueInstant({}, "2027-01-03T10:20:30Z")).toBe("2027-01-03T10:20:30Z");
    expect(valueInstant({ lag: "PT1H" }, "2027-01-03T10:20:30Z")).toBe("2027-01-03T09:20:30Z");
    expect(nextReleaseAt({ lag: "PT1H" }, "2027-01-03T10:20:30Z")).toBeNull();
  });
});

describe("decimals", () => {
  it("rounds down to a step, exactly", () => {
    expect(decRoundDown("1999999999.99", "100000000")).toBe("1900000000");
    expect(decRoundDown("12999", "1000")).toBe("12000");
    expect(decRoundDown("-1", "1000")).toBe("-1000");
    expect(decSub("0.3", "0.1")).toBe("0.2");
    expect(normalizeDecimal("1.500")).toBe("1.5");
  });
});

describe("decimal arithmetic", () => {
  it.each([
    ["decAdd", decAdd("1.25", "-0.25"), "1"],
    ["decAdd", decAdd("-0.1", "-0.02"), "-0.12"],
    ["decAdd", decAdd("999999999999999999999", "1"), "1000000000000000000000"],
    ["decSub", decSub("1", "1.000"), "0"],
    ["decSub", decSub("-1.5", "0.5"), "-2"],
    ["decMul", decMul("-1.5", "2.0"), "-3"],
    ["decMul", decMul("0.1", "0.1"), "0.01"],
    ["decMul", decMul("-2", "-0.25"), "0.5"],
    ["decSum", decSum([]), "0"],
    ["decSum", decSum(["0.1", "0.2", "-0.3"]), "0"],
    ["decAbs", decAbs("-0.5"), "0.5"],
    ["decAbs", decAbs("7.10"), "7.1"],
    ["decRoundDown", decRoundDown("-1.5", "1"), "-2"],
    ["decRoundDown", decRoundDown("-2", "1"), "-2"],
    ["decRoundDown", decRoundDown("0.99", "0.25"), "0.75"],
    ["decRoundDown", decRoundDown("-0.01", "0.25"), "-0.25"],
    ["decRoundDown", decRoundDown("5", "0.5"), "5"],
  ])("%s gives %s", (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it("compares across scales and signs", () => {
    expect(decCmp("1.10", "1.1")).toBe(0);
    expect(decCmp("-0.01", "0")).toBe(-1);
    expect(decCmp("10", "9.999")).toBe(1);
    expect(decCmp("-10", "-9.999")).toBe(-1);
  });

  it("normalizes to one canonical form, with no negative zero", () => {
    expect(normalizeDecimal("-0.0")).toBe("0");
    expect(normalizeDecimal("-00")).toBe("0");
    expect(normalizeDecimal("007.50")).toBe("7.5");
    expect(isDecimal("0")).toBe(true);
    expect(isDecimal("-0.5")).toBe(true);
    expect(isDecimal("-0")).toBe(false);
    expect(isDecimal("1.50")).toBe(false);
    expect(isDecimal("01")).toBe(false);
    expect(isDecimal(1)).toBe(false);
  });

  it.each(["1.", "+1", "1e3", "", ".5", "1,5", " 1"])("refuses %j", (text) => {
    expect(() => normalizeDecimal(text)).toThrow(/not a decimal string/);
    expect(() => decAdd(text, "1")).toThrow(/not a decimal string/);
  });

  it("refuses a round_down step that is not positive", () => {
    expect(() => decRoundDown("10", "0")).toThrow(/must be positive/);
    expect(() => decRoundDown("10", "-1")).toThrow(/must be positive/);
  });

  it("matches scaled BigInt arithmetic on random values", () => {
    let seed = 0x2545f491;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    const SCALE = 6;
    /** `units` scaled by 10^-scale, as a decimal string. */
    const text = (units: bigint, scale: number) => {
      const neg = units < 0n;
      const digits = (neg ? -units : units).toString().padStart(scale + 1, "0");
      const int = digits.slice(0, digits.length - scale);
      const frac = scale > 0 ? `.${digits.slice(digits.length - scale)}` : "";
      return normalizeDecimal(`${neg ? "-" : ""}${int}${frac}`);
    };
    const random = (): [string, bigint] => {
      const units = BigInt(next() % 2_000_000_000) - 1_000_000_000n;
      const scale = next() % (SCALE + 1);
      return [text(units, scale), units * 10n ** BigInt(SCALE - scale)];
    };
    const toText = (scaled: bigint) => text(scaled, SCALE);
    for (let i = 0; i < 2000; i++) {
      const [a, x] = random();
      const [b, y] = random();
      expect(decAdd(a, b)).toBe(toText(x + y));
      expect(decSub(a, b)).toBe(toText(x - y));
      expect(decCmp(a, b)).toBe(x < y ? -1 : x > y ? 1 : 0);
    }
  });
});

describe("suppression strings", () => {
  it("lists configured parts in SPEC.md table order", () => {
    expect(suppressionString(totalRule(), false)).toBe(
      "round_down-100000000; never_decrease; large_change_holdout; max_share-0.3",
    );
    expect(
      suppressionString(
        {
          schedule: { every: "P1D", from: "2026-01-01T00:00:00Z" },
          lag: "P2D",
          min_contributors: "3",
        },
        true,
      ),
    ).toBe("min_contributors-3; freeze");
    expect(suppressionString({}, false)).toBe("none");
  });
});

describe("holdout threshold comes from configuration", () => {
  const h = must(totalRule().large_change_holdout);
  it("selects the step by the threshold_by value", () => {
    expect(holdoutThreshold(h, "100")).toBe("90000000");
    expect(holdoutThreshold(h, "500")).toBe("130000000");
    expect(holdoutThreshold(h, "2500")).toBe("330000000");
  });
  it("uses the strictest step when the selecting value is unknown", () => {
    expect(holdoutThreshold(h, null)).toBe("90000000");
  });
});

describe("total value algorithm", () => {
  it("a typical round changes nothing visible", () => {
    const r = decideMetric(input(set(ten(), "c03", usd(140))));
    expect(r.decision.action).toBe("release");
    expect(r.decision.held_out).toBeUndefined();
    expect(r.decision.true_value).toBe(usd(1040));
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.decision.outcomes).toContain("unchanged");
    expect(r.release?.value_as_of).toBe("2027-01-01T00:00:00Z");
    expect(r.release?.released_at).toBe("2027-01-01T00:31:00Z");
  });

  it("holds out a $250M arrival", () => {
    const r = decideMetric(
      input([...ten(), { contributor_id: "new", value: usd(250), disclosure: null }]),
    );
    expect(r.decision.held_out).toEqual([{ contributor_id: "new", rule: "large_change_holdout" }]);
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.decision.counted?.find((c) => c.contributor_id === "new")?.value).toBe("0");
    expect(r.decision.outcomes).toEqual(
      expect.arrayContaining(["released", "held_out", "unchanged"]),
    );
  });

  it("counts a public or agreed contributor", () => {
    for (const d of ["public", "agreed"] as const) {
      const r = decideMetric(
        input([...ten(), { contributor_id: "new", value: usd(250), disclosure: d }]),
      );
      expect(r.decision.held_out).toBeUndefined();
      expect(r.decision.published_value).toBe(usd(1200));
    }
  });

  it("grows the threshold with the threshold_by metric", () => {
    const cs = set(ten(), "c01", usd(220));
    expect(decideMetric(input(cs)).decision.held_out).toHaveLength(1);
    expect(decideMetric(input(cs, { thresholdByValue: "600" })).decision.held_out).toBeUndefined();
  });

  it("holds a decrease under never_decrease", () => {
    const r = decideMetric(input(set(ten(), "c05", usd(20))));
    expect(r.decision.true_value).toBe(usd(920));
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.decision.outcomes).toContain("decrease_held");
    expect(r.decision.counted?.find((c) => c.contributor_id === "c05")?.value).toBe(usd(20));
  });

  it("holds out a contributor above max_share", () => {
    const three = ten().slice(0, 3);
    const r = decideMetric(
      input(set(three, "c00", usd(180)), { previous: previous(three, usd(300)) }),
    );
    expect(r.decision.held_out).toEqual([{ contributor_id: "c00", rule: "max_share" }]);
    expect(r.decision.published_value).toBe(usd(300));
  });

  it("values a contributor that left the scope at 0", () => {
    const r = countContributors(totalRule({}), ten().slice(1), ten(), "100");
    expect(r.total).toBe(usd(900));
    expect(r.counted.some((c) => c.contributor_id === "c00")).toBe(false);
  });

  it("min_contributors keeps the number until enough contributors changed", () => {
    const rule = totalRule({ min_contributors: "2" });
    const one = decideMetric(input(set(ten(), "c01", usd(150)), { metric: metric(rule) }));
    expect(one.decision.action).toBe("release");
    expect(one.decision.published_value).toBe(usd(1000));
    expect(one.decision.outcomes).toContain("min_contributors_not_met");
    expect(one.release?.value_as_of).toBe("2027-01-01T00:00:00Z");
    const two = decideMetric(
      input(set(set(ten(), "c01", usd(150)), "c02", usd(150)), { metric: metric(rule) }),
    );
    expect(two.decision.published_value).toBe(usd(1100));
  });

  it("fails closed when the rule needs contributors the source did not give", () => {
    const r = decideMetric(input(undefined));
    expect(r.decision.action).toBe("hold");
    expect(r.decision.outcomes).toContain("rule_input_missing");
    expect(r.decision.published_value).toBe(usd(1000));
  });
});

describe("held values and absence", () => {
  it("repeats value, value_as_of and released_at on a day the schedule does not allow", () => {
    const r = decideMetric(input(set(ten(), "c01", usd(150)), { asOf: "2026-12-16T00:00:00Z" }));
    expect(r.decision.action).toBe("hold");
    expect(r.decision.published_value).toBe(usd(1000));
    expect(r.release).toEqual({
      value_as_of: "2026-10-01T00:00:00Z",
      released_at: "2026-10-01T00:31:00Z",
      next_release_not_before: "2027-01-01T00:00:00Z",
    });
  });
  it("holds a frozen metric, with no next release", () => {
    const r = decideMetric(input(ten(), { frozen: true }));
    expect(r.decision.outcomes).toEqual(["frozen"]);
    expect(r.release).not.toHaveProperty("next_release_not_before");
    expect(r.suppression.endsWith("; freeze")).toBe(true);
  });
  it("is absent until its first release", () => {
    const rule = totalRule({ schedule: { every: "P3M", from: "2027-01-01T00:00:00Z" } });
    const r = decideMetric(
      input(ten(), { metric: metric(rule), previous: null, asOf: "2026-12-31T00:00:00Z" }),
    );
    expect(r.release).toBeNull();
    expect(r.decision.published_value).toBeNull();
    expect(r.decision.outcomes).toContain("absent");
  });
  it("applies the lag to value_as_of", () => {
    const m = metric({
      schedule: { every: "P1D", from: "2026-01-01T00:00:00Z" },
      lag: "P2D",
    });
    const r = decideMetric(
      input(undefined, {
        metric: m,
        previous: null,
        asOf: "2026-11-28T00:00:00Z",
        value: {
          metric_key: "test/total_usd",
          cutoff: "2026-11-26T00:00:00Z",
          value: "100",
          input_hashes: [],
        },
      }),
    );
    expect(r.release?.value_as_of).toBe("2026-11-26T00:00:00Z");
    expect(r.release?.next_release_not_before).toBe("2026-11-29T00:00:00Z");
  });
});

describe("preview and report", () => {
  it("previews what the next quarter start would release", () => {
    const p = must(
      previewNextRelease(
        input([...ten(), { contributor_id: "new", value: usd(250), disclosure: null }], {
          asOf: "2027-03-21T00:00:00Z",
        }),
      ),
    );
    expect(p.releaseAt).toBe("2027-04-01T00:00:00Z");
    expect(p.decision.action).toBe("release");
    expect(p.decision.held_out?.[0]?.contributor_id).toBe("new");
  });
  it("summarises decisions without naming contributors", () => {
    const r = decideMetric(
      input([...ten(), { contributor_id: "secret-co", value: usd(250), disclosure: null }]),
    );
    const report = decisionReport({ feed_id: "f", as_of: "2027-01-01T00:00:00Z", revision: 1 }, [
      r.decision,
    ]);
    expect(report.restricted).toBe(true);
    expect(report.summary.join("\n")).not.toContain("secret-co");
    expect(report.summary[0]).toContain("1 held out");
  });
  it("series keys hold the asset, and sorted dimensions when there are any", () => {
    const asset = { id_scheme: "registry-scoped", id: "x:1", name: "not identity" };
    const total = { key: "a/b", asset, dimensions: {} };
    const split = { key: "a/b", asset, dimensions: { z: "1", a: "2" } };
    expect(seriesKey(total)).toBe("a/b:registry-scoped/x%3A1");
    expect(seriesKey(split)).toBe("a/b:registry-scoped/x%3A1:a=2,z=1");
    const token = { id_scheme: "cip0056-instrument", id: "T", admin: "p::1220" };
    expect(seriesKey({ key: "a/b", asset: token })).toBe("a/b:cip0056-instrument/T/p%3A%3A1220");
    // A person may leave the asset out while one series fits.
    expect(findSeries([total, split], "a/b")).toBe(seriesKey(total));
    expect(findSeries([total, split], "a/b:a=2,z=1")).toBe(seriesKey(split));
    expect(findSeries([total, split], seriesKey(split))).toBe(seriesKey(split));
    const two = [total, { ...total, asset: token }];
    expect(findSeries(two, "a/b")).toBeNull();
    expect(findSeries(two, "a/c")).toBeNull();
  });
});
