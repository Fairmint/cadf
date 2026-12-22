/**
 * The public surface of each package entry. Every name here is a promise to
 * users once published, so adding or removing one should be a choice: when
 * this fails, check the change is intended and update with `vitest -u`.
 */
import { describe, expect, it } from "vitest";

const ENTRIES: Record<string, () => Promise<object>> = {
  ".": () => import("../src/index.js"),
  "./consumer": () => import("../src/consumer/index.js"),
  "./core": () => import("../src/core/index.js"),
  "./publisher": () => import("../src/publisher/index.js"),
  "./rules": () => import("../src/rules/index.js"),
  "./runtime": () => import("../src/runtime/index.js"),
  "./server": () => import("../src/server/index.js"),
  "./sinks": () => import("../src/sinks/index.js"),
  "./testing": () => import("../src/testing/index.js"),
  "./validate": () => import("../src/validate/index.js"),
  "./canton": () => import("../src/canton/index.js"),
  "./service": () => import("../src/service/index.js"),
};

describe("package entries", () => {
  it.each(Object.keys(ENTRIES))("%s exports its documented names", async (entry) => {
    const mod = await ENTRIES[entry]?.();
    expect(Object.keys(mod ?? {}).sort()).toMatchSnapshot();
  });

  it("cover every entry of package.json", async () => {
    const pkg = (await import("../package.json", { with: { type: "json" } })).default;
    const code = Object.keys(pkg.exports).filter((e) => !/daml-js|\*|package\.json/.test(e));
    expect(code.sort()).toEqual(Object.keys(ENTRIES).sort());
  });
});
