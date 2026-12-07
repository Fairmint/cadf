import { describe, expect, it } from "vitest";
import { normalizeDecimal } from "../src/rules/decimal.js";
import {
  atomEntryIds,
  hasAtomFeedElement,
  isJsonDocumentUrl,
  trimTrailingSlashes,
  unescapeXml,
  withoutTrailingSlash,
} from "../src/validate/text-scan.js";

/* The regexes these helpers replace, kept here as the reference behaviour. */
const refTrimSlashes = (s: string) => s.replace(/\/+$/, "");
const refWithoutSlash = (s: string) => s.replace(/\/$/, "");
const refIsJson = (s: string) => /\.json(\?.*)?$/.test(s);
const refHasAtom = (s: string) => /<feed\b[^>]*xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/.test(s);
const refEntryIds = (s: string) =>
  [...s.matchAll(/<entry\b[\s\S]*?<id>([\s\S]*?)<\/id>[\s\S]*?<\/entry>/g)].map((m) =>
    unescapeXml(m[1] ?? "").trim(),
  );

/** Deterministic pseudo-random strings built from tokens that exercise each pattern. */
function randomStrings(tokens: readonly string[], count: number, maxTokens: number): string[] {
  let seed = 0x2545f491;
  const next = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
  const out: string[] = [];
  for (let n = 0; n < count; n++) {
    let s = "";
    const len = Math.floor(next() * (maxTokens + 1));
    for (let i = 0; i < len; i++) s += tokens[Math.floor(next() * tokens.length)];
    out.push(s);
  }
  return out;
}

const ATOM = 'xmlns="http://www.w3.org/2005/Atom"';

/** Runs `fn` and returns elapsed milliseconds. */
function timed(fn: () => void): number {
  const t = performance.now();
  fn();
  return performance.now() - t;
}

describe("text-scan helpers match the regexes they replace", () => {
  it("trimTrailingSlashes / withoutTrailingSlash", () => {
    const cases = [
      "",
      "/",
      "//",
      "https://a.example",
      "https://a.example/",
      "https://a.example///",
      "a/b/",
      ...randomStrings(["/", "a", ".", ":", "\n"], 500, 8),
    ];
    for (const s of cases) {
      expect(trimTrailingSlashes(s), JSON.stringify(s)).toBe(refTrimSlashes(s));
      expect(withoutTrailingSlash(s), JSON.stringify(s)).toBe(refWithoutSlash(s));
    }
  });

  it("isJsonDocumentUrl", () => {
    const cases = [
      "https://a.example/.well-known/canton-asset-feed.json",
      "https://a.example/x.json?v=1",
      "https://a.example/x.json?",
      "https://a.example/x.jsonx",
      "https://a.example/x.json?a\nb",
      "https://a.example/x.json?a\nb.json",
      "x.json?a b.json?c",
      "https://a.example/",
      ...randomStrings([".json", "?", "x", "\n", "\r", " ", "/", "."], 2000, 6),
    ];
    for (const s of cases) expect(isJsonDocumentUrl(s), JSON.stringify(s)).toBe(refIsJson(s));
  });

  it("hasAtomFeedElement", () => {
    const cases = [
      `<feed ${ATOM}>`,
      `<?xml version="1.0"?><feed ${ATOM} xml:lang="en"><title>t</title></feed>`,
      `<feeds ${ATOM}>`,
      `<feed>${ATOM}`,
      `<feed a="1"><feed ${ATOM}>`,
      `<feed ${ATOM}`,
      `<feedx <feed ${ATOM}`,
      ...randomStrings(["<feed", " ", ">", "x", "_", ATOM, "-"], 2000, 6),
    ];
    for (const s of cases) expect(hasAtomFeedElement(s), JSON.stringify(s)).toBe(refHasAtom(s));
  });

  it("atomEntryIds", () => {
    const cases = [
      "<feed><entry><id>a</id></entry><entry><id>b</id><title/></entry></feed>",
      "<entry><id>a</id>",
      "<entryx><id>a</id></entry>",
      "<entry><id>a</id></entry><entry><id>b</id>",
      "<entry <id></id></entry>",
      "<entry><id> cadf:a&amp;b&lt;c </id></entry>",
      ...randomStrings(
        ["<entry", "<entryx", "<id>", "</id>", "</entry>", "a", " ", "&amp;"],
        3000,
        8,
      ),
    ];
    for (const s of cases) expect(atomEntryIds(s), JSON.stringify(s)).toEqual(refEntryIds(s));
    expect(atomEntryIds("<entry><id> a&amp;b&lt;c&amp;lt; </id></entry>")).toEqual(["a&b<c&lt;"]);
  });
});

describe("text-scan helpers stay linear on adversarial input", () => {
  const N = 200_000;

  it("handles long runs of '/' and '.json?'", () => {
    const slashes = `${"/".repeat(N)}x`;
    const jsonQ = `.json?${".json?".repeat(N)}\n`;
    const ms = timed(() => {
      expect(trimTrailingSlashes(slashes)).toBe(slashes);
      expect(trimTrailingSlashes("/".repeat(N))).toBe("");
      expect(isJsonDocumentUrl(jsonQ)).toBe(false);
      expect(isJsonDocumentUrl(`${jsonQ}x.json`)).toBe(true);
    });
    expect(ms).toBeLessThan(1000);
  });

  it("handles a body of unterminated <feed and <entry tags", () => {
    const feeds = "<feed ".repeat(N);
    const entries = "<entry<id>".repeat(N);
    const ms = timed(() => {
      expect(hasAtomFeedElement(feeds)).toBe(false);
      expect(atomEntryIds(entries)).toEqual([]);
      expect(atomEntryIds(`${"<entry><id>x</id></entry>".repeat(N / 10)}`)).toHaveLength(N / 10);
    });
    expect(ms).toBeLessThan(1000);
  });

  it("normalizes a decimal with a long run of fraction zeros", () => {
    const text = `0.${"0".repeat(N)}1`;
    const ms = timed(() => {
      expect(normalizeDecimal(text)).toBe(text);
      expect(normalizeDecimal(`1.${"0".repeat(N)}`)).toBe("1");
    });
    expect(ms).toBeLessThan(1000);
  });
});
