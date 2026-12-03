import { describe, expect, it } from "vitest";
import { specFiles } from "../scripts/embed-spec.js";
import { PROFILES, SCHEMAS } from "../src/validate/spec.generated.js";

describe("embedded spec", () => {
  it("matches spec/schema and spec/profiles (run `bun run spec` after editing them)", () => {
    const files = specFiles();
    expect(SCHEMAS).toEqual(files.schemas);
    expect(PROFILES).toEqual(files.profiles);
  });
});
