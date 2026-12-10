/**
 * `@fairmint/cadf/consumer`, `@fairmint/cadf/core` and `@fairmint/cadf/testing`
 * bundle for a browser:
 * esbuild with `platform: "browser"` cannot resolve a Node.js built-in, so
 * any `node:` import (direct or through a dependency) fails this test, and
 * the bundle must not lean on Node globals either.
 */
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const entry = (path: string) => fileURLToPath(new URL(`../../src/${path}`, import.meta.url));

describe("browser bundle", () => {
  it("bundles the consumer, core and the test feed for the browser with no Node.js built-in", async () => {
    const result = await build({
      entryPoints: {
        consumer: entry("consumer/index.ts"),
        core: entry("core/index.ts"),
        testing: entry("testing/index.ts"),
      },
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      write: false,
      metafile: true,
      outdir: "browser-bundle",
      logLevel: "silent",
    });
    expect(result.errors).toEqual([]);
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.some((i) => i.includes("src/consumer/verify.ts"))).toBe(true);
    expect(inputs.some((i) => i.includes("@noble/curves"))).toBe(true);
    expect(inputs.filter((i) => i.startsWith("node:") || isBuiltin(i))).toEqual([]);
    for (const out of Object.values(result.metafile.outputs)) {
      expect(out.imports.filter((i) => i.external)).toEqual([]);
    }
    for (const file of result.outputFiles) {
      expect(file.text, file.path).not.toMatch(/\bBuffer\.|\bprocess\.|\brequire\(/);
    }
  });
});
