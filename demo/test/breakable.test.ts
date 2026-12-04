import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Breakable, breakPoints } from "../src/components/ui";

describe("Breakable", () => {
  it("splits a long key after each separator and keeps every character", () => {
    const key = "example.com/canton_transactions_submitted_count · network=devnet,role=x";
    const parts = breakPoints(key);
    expect(parts.join("")).toBe(key);
    expect(parts).toEqual([
      "example.",
      "com/",
      "canton_",
      "transactions_",
      "submitted_",
      "count · network=",
      "devnet,",
      "role=",
      "x",
    ]);
    expect(breakPoints("Cadf.Declaration:CadfDeclaration")).toEqual([
      "Cadf.",
      "Declaration:",
      "CadfDeclaration",
    ]);
    expect(breakPoints("plain")).toEqual(["plain"]);
    expect(breakPoints("")).toEqual([]);
  });

  it("renders the text with a break opportunity after each separator and the full text as its title", () => {
    const html = renderToStaticMarkup(
      createElement(Breakable, {
        value: "Cadf.Declaration:CadfDeclaration",
        className: "metric-key",
      }),
    );
    expect(html).toBe(
      '<code class="breakable metric-key" title="Cadf.Declaration:CadfDeclaration">Cadf.<wbr/>Declaration:<wbr/>CadfDeclaration</code>',
    );
  });
});
