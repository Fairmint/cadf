import { describe, expect, it } from "vitest";
import { exampleMethodologyText, specFiles } from "../scripts/embed-spec.js";
import { EXAMPLE_METHODOLOGY_TEXT } from "../src/testing/methodology.generated.js";
import { PROFILES, SCHEMAS } from "../src/validate/spec.generated.js";

describe("embedded spec", () => {
  it("matches spec/schema and spec/profiles (run `bun run spec` after editing them)", () => {
    const files = specFiles();
    expect(SCHEMAS).toEqual(files.schemas);
    expect(PROFILES).toEqual(files.profiles);
  });

  it("matches spec/examples/methodology.json (run `bun run spec` after editing it)", () => {
    expect(EXAMPLE_METHODOLOGY_TEXT).toBe(exampleMethodologyText());
  });
});
