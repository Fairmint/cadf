/**
 * What a feed may change under its readers: the host its documents are on, and entries with values
 * that a later version of the standard adds (SPEC.md 9.1 and 13).
 */
import { describe, expect, it } from "vitest";
import { followFeed, type JsonObject } from "../../src/consumer/index.js";

import { createTestFeed, type TestFeed } from "../../src/testing/index.js";
import { readDocument, validateFeed } from "../../src/validate/index.js";

type Edit = (path: string, document: JsonObject) => JsonObject | null;

/** `response` with another document, and the headers it had. */
function answer(response: Response, document: JsonObject): Response {
  return new Response(JSON.stringify(document), {
    status: response.status,
    headers: response.headers,
  });
}

/** The feed's `fetch` with its JSON documents edited; null is a 404. */
function edited(feed: TestFeed, edit: Edit): typeof fetch {
  return async (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    const response = await feed.fetch(input, init);
    if (!response.headers.get("content-type")?.includes("json")) return response;
    if (response.status !== 200) return response;
    const document = edit(pathname, (await response.json()) as JsonObject);
    if (document === null) return new Response(null, { status: 404 });
    return answer(response, document);
  };
}

const failures = async (baseUrl: string, fetchFeed: typeof fetch) =>
  (await validateFeed({ baseUrl, fetch: fetchFeed })).findings.filter((f) => f.status === "fail");

describe("a feed that moved to another host", () => {
  const OLD = "https://old.example.test";
  const NEW = "https://new.example.test/cadf";

  /** The feed of OLD served at NEW only: every link moved, the signed items as they are. */
  async function moved(edit: (url: URL, response: Response) => Promise<Response> | Response) {
    const feed = await createTestFeed({ snapshots: 2, baseUrl: OLD });
    const at: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.href.startsWith(NEW)) return new Response(null, { status: 404 });
      const response = await feed.fetch(url.href.replace(NEW, OLD), init);
      if (/\/(archive|methodology)\//.test(url.pathname)) return edit(url, response);
      if (response.status !== 200 || url.pathname.endsWith(".atom")) return response;
      const { items, ...links } = (await response.json()) as JsonObject;
      const body = JSON.parse(JSON.stringify(links).replaceAll(OLD, NEW));
      return answer(response, items === undefined ? body : { ...body, items });
    };
    return { feed, at };
  }

  it("is verified with the methodology beside the one discovery lists", async () => {
    const { at } = await moved((_url, response) => response);
    const reader = followFeed(NEW, { fetch: at });
    const { items } = await reader.sync();
    expect(items.length).toBeGreaterThan(0);
    expect(items.flatMap((i) => i.problems)).toEqual([]);
    expect(items[0]?.verification.item?.evidence.methodology.startsWith(OLD)).toBe(true);
    expect(await failures(NEW, at)).toEqual([]);
  });

  it("is not verified with another methodology under that name", async () => {
    const { at } = await moved(async (url, response) => {
      if (!url.pathname.includes("/methodology/")) return response;
      const document = (await response.json()) as JsonObject;
      return new Response(JSON.stringify({ ...document, description: "Another text." }), {
        headers: { "content-type": "application/json" },
      });
    });
    const reader = followFeed(NEW, { fetch: at });
    await reader.sync();
    expect(reader.items()).toEqual([]);
    expect(await failures(NEW, at)).not.toEqual([]);
  });
});

describe("a value that this version does not know", () => {
  const entries = (value: unknown): JsonObject[] => value as JsonObject[];
  const isDiscovery = (path: string) => path.endsWith("/.well-known/canton-asset-feed.json");

  it("in another signing key, or another feed, leaves the rest readable", async () => {
    const feed = await createTestFeed({ snapshots: 2 });
    let seen = 0;
    const later = edited(feed, (path, document) => {
      if (!isDiscovery(path)) return document;
      seen++;
      const [key] = entries(document.signing_keys);
      const [entry] = entries(document.feeds);
      return {
        ...document,
        signing_keys: [...entries(document.signing_keys), { ...key, key_id: "k2", alg: "alg-9" }],
        feeds: [{ ...entry, feed_id: "another-feed", mode: "later-mode" }, { ...entry }],
      } as JsonObject;
    });
    const reader = followFeed(feed.baseUrl, { fetch: later, feedId: feed.feedId });
    const { items } = await reader.sync();
    expect(seen).toBeGreaterThan(0);
    expect(items.length).toBeGreaterThan(0);
    expect(items.flatMap((i) => i.problems)).toEqual([]);
    await expect(
      followFeed(feed.baseUrl, { fetch: later, feedId: "another-feed" }).sync(),
    ).rejects.toThrow(/this version cannot read feed another-feed: .*mode/);
  });

  it("in the key that signed, refuses that key's items and nothing else", async () => {
    const feed = await createTestFeed({ snapshots: 1 });
    const later = edited(feed, (path, document) =>
      isDiscovery(path)
        ? ({
            ...document,
            signing_keys: entries(document.signing_keys).map((k) => ({ ...k, alg: "alg-9" })),
          } as JsonObject)
        : document,
    );
    const reader = followFeed(feed.baseUrl, { fetch: later });
    const { items } = await reader.sync();
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => !i.ok)).toBe(true);
    expect(reader.items()).toEqual([]);
  });

  it("is read only inside an entry: a wrong type and a wrong document stay refused", async () => {
    const feed = await createTestFeed({ snapshots: 1 });
    const response = await feed.fetch(`${feed.baseUrl}/.well-known/canton-asset-feed.json`);
    const document = (await response.json()) as JsonObject;
    const [key] = entries(document.signing_keys);
    const withKey = (over: Record<string, unknown>) =>
      readDocument("discovery", { ...document, signing_keys: [{ ...key, ...over }] }).ok;
    expect(withKey({ status: "dormant" })).toBe(true);
    expect(withKey({ status: 1 })).toBe(false);
    expect(withKey({ public_key: undefined })).toBe(false);
    expect(readDocument("discovery", { ...document, spec_version: "later" }).ok).toBe(false);
  });

  it("is a warning of the validator in a document of a later version, else a failure", async () => {
    const feed = await createTestFeed({ snapshots: 1 });
    const later = (spec_version?: string) =>
      edited(feed, (path, document) =>
        isDiscovery(path)
          ? ({
              ...document,
              ...(spec_version ? { spec_version } : {}),
              signing_keys: [
                ...entries(document.signing_keys),
                { ...entries(document.signing_keys)[0], key_id: "k2", alg: "alg-9" },
              ],
            } as JsonObject)
          : document,
      );
    expect(await failures(feed.baseUrl, later())).not.toEqual([]);
    expect(await failures(feed.baseUrl, later("0.9"))).toEqual([]);
  });
});
