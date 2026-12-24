import { describe, expect, it } from "vitest";
import {
  CorrectionRequestError,
  checkCorrectionRequest,
  type NewCorrectionRequest,
} from "../../src/runtime/index.js";
import { EXAMPLE_ASSET, exampleMethodology } from "../helpers/feed.js";

const REQUEST: NewCorrectionRequest = {
  feedId: "example-equity",
  asOf: "2026-06-04T00:00:00Z",
  series: ["example.com/issuers_count", "equity-aggregate/holders_count"],
  reason: "source fixed",
  requestedBy: "a@example.com",
};

describe("checkCorrectionRequest", () => {
  const methodology = exampleMethodology();

  it("returns the request with its series deduplicated and sorted", () => {
    const checked = checkCorrectionRequest(methodology, {
      ...REQUEST,
      series: [...REQUEST.series, "equity-aggregate/holders_count"],
    });
    expect(checked).toEqual({
      ...REQUEST,
      series: ["equity-aggregate/holders_count", "example.com/issuers_count"].map(
        (metric) => `${metric}:${EXAMPLE_ASSET}`,
      ),
    });
  });

  it("names every problem at once", () => {
    const bad = () =>
      checkCorrectionRequest(methodology, {
        feedId: "other-feed",
        asOf: "2026-6-3",
        series: ["no/such_series"],
        reason: " ",
        requestedBy: "",
      });
    expect(bad).toThrow(CorrectionRequestError);
    expect(bad).toThrow(
      "requestedBy is required; a correction needs a reason; asOf must be YYYY-MM-DDTHH:MM:SSZ; " +
        "feed other-feed is not the methodology's feed example-equity; unknown series no/such_series",
    );
    expect(() => checkCorrectionRequest(methodology, { ...REQUEST, series: [] })).toThrow(
      "a correction names at least one series",
    );
  });
});
