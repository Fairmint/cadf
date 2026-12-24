import { describe, expect, it } from "vitest";
import {
  checkMethodology,
  checkMethodologyProfiles,
  type Methodology,
  type MethodologyMetric,
} from "../../src/publisher/index.js";
import { bundledProfiles } from "../../src/validate/index.js";
import { exampleMethodology } from "../helpers/feed.js";

/** The example methodology with one entry changed. */
function withMetric(key: string, over: Partial<MethodologyMetric>): Methodology {
  const m = exampleMethodology();
  return { ...m, metrics: m.metrics.map((x) => (x.key === key ? { ...x, ...over } : x)) };
}

const VALUATION = "equity-aggregate/valuation_usd";
const ONBOARDED = "example.com/issuers_count";

describe("checkMethodologyProfiles", () => {
  it("accepts the example methodology", () => {
    expect(checkMethodologyProfiles(exampleMethodology())).toEqual({ errors: [], warnings: [] });
  });

  it.each<[string, Partial<MethodologyMetric>, RegExp]>([
    ["unit", { unit: "eur" }, /unit eur is not the profile's usd/],
    [
      "kind",
      { kind: "flow", series_start: "2026-06-01T00:00:00Z" },
      /kind flow is not the profile's point/,
    ],
    ["aggregation", { aggregation: "record" }, /is not the publisher level/],
    ["dimension", { dimensions: { colour: "red" } }, /colour/],
  ])("names the series whose %s the items would fail validation for", (_what, over, message) => {
    const m = withMetric(VALUATION, over);
    const { errors } = checkMethodologyProfiles(m);
    expect(errors.join("\n")).toMatch(message);
    expect(errors.every((e) => e.startsWith(VALUATION))).toBe(true);
  });

  it("is not part of the checks that read published files", () => {
    expect(checkMethodology(withMetric(VALUATION, { aggregation: "record" }))).toEqual([]);
  });

  it("warns once of a profile it does not hold, and takes the profiles to use", () => {
    const m = withMetric(ONBOARDED, { profile: "example.com/custom/0.1" });
    const { errors, warnings } = checkMethodologyProfiles(m);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("example.com/custom/0.1")]);
    const none = checkMethodologyProfiles(m, new Map());
    expect(none.warnings).toHaveLength(new Set(m.metrics.map((x) => x.profile)).size);
    expect(checkMethodologyProfiles(exampleMethodology(), bundledProfiles()).warnings).toEqual([]);
  });
});
