/**
 * A synthetic publisher for the demo's tests: the specification's example
 * documents (never a live feed), served at their own base URL with pages of
 * two items, `next` cursors, strong `ETag`s and `304 Not Modified`.
 */
import { readFileSync } from "node:fs";
import type { FetchLike, FetchResponse, JsonObject } from "@fairmint/cadf/consumer";

export const BASE = "https://feed.example.com";
const EXAMPLES = new URL("../../spec/examples/", import.meta.url);

export function example(name: string): JsonObject {
  return JSON.parse(readFileSync(new URL(name, EXAMPLES), "utf8")) as JsonObject;
}

function response(status: number, body: string, headers: Record<string, string>): FetchResponse {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    text: async () => body,
  };
}

async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return `"${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
}

export interface FakePublisher {
  readonly fetch: FetchLike;
  /** Requested paths with their query, and ` (If-None-Match)` on a conditional one. */
  readonly log: string[];
  /** The items the feed serves, in publication order; a test may change them. */
  items: JsonObject[];
  /** When false, responses carry no ETag (as a browser sees a server that does not expose it). */
  exposeEtag: boolean;
  /** Paths answered with a 500, as a transient network error does. */
  failPaths: Set<string>;
  /** Unsigned supersessions added to the first page, beyond those the items' `replaces` imply. */
  extraSupersessions: { item_id: string; replaced_by: string }[];
}

export function fakePublisher(): FakePublisher {
  const feedPage = example("feed.json");
  const publisher: FakePublisher = {
    log: [],
    items: structuredClone(feedPage.items as JsonObject[]),
    exposeEtag: true,
    failPaths: new Set(),
    extraSupersessions: [],
    fetch: async (url, init) => {
      const u = new URL(url);
      const ifNoneMatch = init.headers["if-none-match"];
      publisher.log.push(`${u.pathname}${u.search}${ifNoneMatch ? " (If-None-Match)" : ""}`);
      if (u.origin !== BASE) return response(404, "", {});
      if (publisher.failPaths.has(u.pathname)) return response(500, "", {});
      let body: string;
      switch (u.pathname) {
        case "/.well-known/canton-asset-feed.json":
          body = JSON.stringify(example("discovery.json"));
          break;
        case "/methodology/example-equity-0.1":
          body = readFileSync(new URL("methodology.json", EXAMPLES), "utf8");
          break;
        case "/example-equity/archive/2026-12-31":
          body = JSON.stringify(example("archive.json"));
          break;
        case "/example-equity/feed.json": {
          const since = u.searchParams.get("since") ?? "start";
          const from = since === "start" ? 0 : Number(since.replace(/^i/, ""));
          const page = publisher.items.slice(from, from + 2);
          const to = from + page.length;
          body = JSON.stringify({
            ...feedPage,
            next: page.length === 0 ? since : `i${to}`,
            has_more: to < publisher.items.length,
            supersessions: [
              ...(from === 0 ? publisher.extraSupersessions : []),
              ...page.flatMap((i) =>
                typeof i.replaces === "string"
                  ? [{ item_id: i.replaces, replaced_by: i.item_id }]
                  : [],
              ),
            ],
            items: page,
          });
          break;
        }
        default:
          return response(404, "", {});
      }
      const etag = await etagOf(body);
      if (ifNoneMatch === etag) return response(304, "", { etag });
      return response(200, body, publisher.exposeEtag ? { etag } : {});
    },
  };
  return publisher;
}
