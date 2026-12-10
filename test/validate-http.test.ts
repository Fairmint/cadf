/**
 * The HTTP conformance checks `cadf validate` exists to fail: a server that
 * answers a document wrongly must fail (or warn on) the check that reads it.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { HttpClient, HttpResponse, ValidationReport } from "../src/validate/index.js";
import { validateFeed } from "../src/validate/index.js";
import {
  BASE_URL,
  FEED_PATH,
  type FeedFixture,
  httpClient,
  publishedFeed,
} from "./server/fixture.js";

let fixture: FeedFixture;

beforeAll(async () => {
  fixture = await publishedFeed();
});

const FEED_URL = `https://feed.example${FEED_PATH}/feed.json`;
const DISCOVERY_URL = `${BASE_URL}/.well-known/canton-asset-feed.json`;

/** The fixture's client, with `url` (requested with no conditional header) answered by `change`. */
function tampered(url: string, change: (res: HttpResponse) => HttpResponse): HttpClient {
  const inner = httpClient(() => fixture.context);
  return {
    async get(target, headers) {
      const res = await inner.get(target, headers);
      return target === url && headers?.["if-none-match"] === undefined ? change(res) : res;
    },
  };
}

function withHeader(res: HttpResponse, name: string, value: string | null): HttpResponse {
  return {
    ...res,
    header: (n) => (n.toLowerCase() === name ? value : res.header(n)),
  };
}

function findings(r: ValidationReport, status: "fail" | "warn", check: string): string[] {
  return r.findings.filter((f) => f.status === status && f.check === check).map((f) => f.message);
}

describe("cadf validate fails a server that answers HTTP wrongly", () => {
  it("passes the untampered fixture", async () => {
    const r = await validateFeed({ baseUrl: BASE_URL, http: httpClient(() => fixture.context) });
    expect(r.findings.filter((f) => f.status === "fail")).toEqual([]);
  });

  it.each([
    ["no ETag", (res: HttpResponse) => withHeader(res, "etag", null), /response has no ETag/],
    ["a weak ETag", (res: HttpResponse) => withHeader(res, "etag", 'W/"x"'), /is weak/],
  ])("fails a feed page with %s", async (_, change, message) => {
    const r = await validateFeed({ baseUrl: BASE_URL, http: tampered(FEED_URL, change) });
    expect(findings(r, "fail", "feed.etag")).toContainEqual(expect.stringMatching(message));
    expect(r.ok).toBe(false);
  });

  it("warns on an unquoted ETag", async () => {
    const http = tampered(FEED_URL, (res) => withHeader(res, "etag", "abc"));
    const r = await validateFeed({ baseUrl: BASE_URL, http });
    expect(findings(r, "warn", "feed.etag")).toContainEqual(
      expect.stringMatching(/not a quoted entity tag/),
    );
  });

  it("warns on a JSON document served as another content type", async () => {
    const http = tampered(DISCOVERY_URL, (res) => withHeader(res, "content-type", "text/html"));
    const r = await validateFeed({ baseUrl: BASE_URL, http });
    expect(findings(r, "warn", "discovery")).toContainEqual(
      expect.stringMatching(/content-type is 'text\/html', expected application\/json/),
    );
    expect(r.ok).toBe(true);
  });

  it("fails a document answered with HTTP 500", async () => {
    const http = tampered(DISCOVERY_URL, (res) => ({ ...res, status: 500 }));
    const r = await validateFeed({ baseUrl: BASE_URL, http });
    expect(findings(r, "fail", "discovery")).toEqual(["HTTP 500, expected 200"]);
  });

  it("fails a request that does not complete", async () => {
    const http: HttpClient = {
      get: () => Promise.reject(new Error("connection refused")),
    };
    const r = await validateFeed({ baseUrl: BASE_URL, http });
    expect(findings(r, "fail", "discovery")).toEqual(["request failed: connection refused"]);
  });
});
