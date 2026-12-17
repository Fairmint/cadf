/**
 * `@fairmint/cadf/daml-js` (`daml-js/`, written by `bun run daml-js` from the DAR; the daml workflow
 * checks it is current) registers CadfDeclaration with `@daml/types` under the template id and
 * package id the anchor and the specification use.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { lookupTemplate } from "@daml/types";
import { describe, expect, it } from "vitest";
import { CADF_DECLARATION_TEMPLATE_ID } from "../src/canton/ledger.js";
import { DECLARATION_RELEASES } from "../src/internal/protocol.js";

const require = createRequire(import.meta.url);
const bindings = require("@fairmint/cadf/daml-js");
const template = bindings.Cadf.Declaration.CadfDeclaration;

describe("@fairmint/cadf/daml-js", () => {
  it("is the released DAR's package", () => {
    const readme = readFileSync(new URL("../daml/README.md", import.meta.url), "utf8");
    expect(readme).toContain(`\`${bindings.packageId}\``);
  });

  it("names the template the ledger anchor creates and registers it by name and by package id", () => {
    expect(template.templateId).toBe(CADF_DECLARATION_TEMPLATE_ID);
    expect(lookupTemplate(CADF_DECLARATION_TEMPLATE_ID)).toBe(template);
    // The Ledger JSON API reports a created contract's template under its package id.
    expect(lookupTemplate(`${bindings.packageId}:Cadf.Declaration:CadfDeclaration`)).toBe(template);
  });

  it("registers the template under the released package id", () => {
    const readme = readFileSync(new URL("../daml/README.md", import.meta.url), "utf8");
    const released = [
      ...readme.matchAll(/^\| [\d.]+ \| `[^`]+` \| `[0-9a-f]{64}` \| `([0-9a-f]{64})` \|$/gm),
    ].map(([, id]) => id);
    for (const id of released) {
      expect(lookupTemplate(`${id}:Cadf.Declaration:CadfDeclaration`)).toBe(template);
    }
    // The validator's release list is the README's, these bindings' own package included.
    expect(DECLARATION_RELEASES.map((r) => r.packageId)).toEqual(released);
    expect(released).toContain(bindings.packageId);
  });

  it("has Archive, the check, the advance and the observer additions and removals as its only choices", () => {
    const choices = Object.values(template).flatMap((v) =>
      v !== null && typeof v === "object" && "choiceName" in v ? [v.choiceName] : [],
    );
    expect(choices.sort()).toEqual([
      "Archive",
      "CadfDeclaration_AddObservers",
      "CadfDeclaration_Advance",
      "CadfDeclaration_Check",
      "CadfDeclaration_RemoveObservers",
    ]);
  });

  it("decodes a declaration's create arguments", () => {
    const args = {
      publisher: "publisher::1220",
      observers: [],
      feedId: "feed",
      asOf: "2026-12-01T00:00:00Z",
      specVersion: "0.3",
      profiles: ["equity/0.1"],
      methodologyHash: "0".repeat(64),
      mode: "Root",
      merkleRoot: "1".repeat(64),
      items: [],
      signingKeyId: "key",
      revision: "1",
      supersedes: null,
      history: { size: "2", root: "2".repeat(64), previous: "00ab" },
    };
    expect(template.decoder.runWithException(args)).toEqual(args);
    // 0.6.0: every declaration carries a history.
    expect(() => template.decoder.runWithException({ ...args, history: null })).toThrow();
  });
});
