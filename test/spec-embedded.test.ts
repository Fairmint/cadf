import { describe, expect, it } from "vitest";
import { exampleMethodologyText, specFiles } from "../scripts/embed-spec.js";
import { EXAMPLE_METHODOLOGY_TEXT } from "../src/testing/methodology.generated.js";
import { SCHEMA_BASE } from "../src/validate/schemas.js";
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

  it("gives every schema an $id under the public schema base", () => {
    const ids = Object.values(specFiles().schemas).map((s) => (s as { $id?: string }).$id ?? "");
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id.startsWith(SCHEMA_BASE)).toBe(true);
      expect(id).not.toContain(".invalid");
    }
    expect(SCHEMA_BASE).toBe("https://fairmint.github.io/cadf/schema/0.1/");
  });
});
