import { describe, expect, it } from "vitest";
import {
  CorrectionRequestError,
  checkCorrectionRequest,
  type NewCorrectionRequest,
} from "../../src/runtime/index.js";
import { exampleMethodology } from "../helpers/feed.js";

const REQUEST: NewCorrectionRequest = {
  feedId: "example-equity",
  date: "2026-06-03",
  series: ["example.com/companies_onboarded_count", "equity/holders_count"],
  reason: "source fixed",
  requestedBy: "a@example.com",
};

describe("checkCorrectionRequest", () => {
  const methodology = exampleMethodology();

  it("returns the request with its series deduplicated and sorted", () => {
    const checked = checkCorrectionRequest(methodology, {
      ...REQUEST,
      series: [...REQUEST.series, "equity/holders_count"],
    });
    expect(checked).toEqual({
      ...REQUEST,
      series: ["equity/holders_count", "example.com/companies_onboarded_count"],
    });
  });

  it("names every problem at once", () => {
    const bad = () =>
      checkCorrectionRequest(methodology, {
        feedId: "other-feed",
        date: "2026-6-3",
        series: ["no/such_series"],
        reason: " ",
        requestedBy: "",
      });
    expect(bad).toThrow(CorrectionRequestError);
    expect(bad).toThrow(
      "requestedBy is required; a correction needs a reason; date must be YYYY-MM-DD; " +
        "feed other-feed is not the methodology's feed example-equity; unknown series no/such_series",
    );
    expect(() => checkCorrectionRequest(methodology, { ...REQUEST, series: [] })).toThrow(
      "a correction names at least one series",
    );
  });
});
