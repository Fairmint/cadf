import { beforeAll, describe, expect, it } from "vitest";
import {
  archiveResponse,
  createFeedHandler,
  FeedHttpError,
  type FeedServerContext,
  feedJsonResponse,
  MAX_PAGE_SIZE,
  parseFeedQuery,
  routeFeedRequest,
} from "../../src/server/index.js";
import { BASE_PATH, FEED_ID, FEED_PATH, ORIGIN, publishedFeed, request } from "./fixture.js";

let context: FeedServerContext;

beforeAll(async () => {
  context = (await publishedFeed()).context;
});

async function get(path: string, method = "GET") {
  const res = await request(context, `${ORIGIN}${path}`, {}, method);
  return { ...res, json: res.body === "" ? null : (JSON.parse(res.body) as unknown) };
}

describe("createFeedHandler", () => {
  it.each([
    ["/methodology/%E0", "invalid_path"],
    ["/keys/%E0", "invalid_path"],
    ["/%E0/feed.json", "invalid_path"],
    ["/methodology/.hidden", "invalid_path"],
    [`/${FEED_ID}/archive/2026-02-30`, "invalid_date"],
    [`/${FEED_ID}/archive/..%2Fx`, "invalid_date"],
    [`/${FEED_ID}/feed.json?limit=0`, "invalid_limit"],
    [`/${FEED_ID}/feed.json?limit=${MAX_PAGE_SIZE + 1}`, "invalid_limit"],
    [`/${FEED_ID}/feed.json?limit=1e2`, "invalid_limit"],
    [`/${FEED_ID}/feed.json?limit=+5`, "invalid_limit"],
    [`/${FEED_ID}/feed.json?since=a%20b`, "invalid_cursor"],
    [`/${FEED_ID}/feed.atom?since=${"a".repeat(513)}`, "invalid_cursor"],
  ])("answers 400 to %s", async (path, code) => {
    const res = await get(`${BASE_PATH}${path}`);
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: code });
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
  });

  it("answers 404 not_found to a path that is no route, inside or outside the base path", async () => {
    for (const path of [
      `${BASE_PATH}/nope`,
      `${BASE_PATH}/a/b/c`,
      "/other",
      `${BASE_PATH}x/keys/k`,
    ]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(res.json, path).toMatchObject({ error: "not_found" });
    }
  });

  it("maps a handler's refusal to its status and code", async () => {
    const res = await get(`${BASE_PATH}/no-such-feed/feed.json`);
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ error: "feed_not_found", message: "no feed no-such-feed" });
  });

  it("answers 405 to anything but GET and HEAD", async () => {
    const res = await get(`${FEED_PATH}/feed.json`, "POST");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });

  it("answers HEAD with the GET headers and no body", async () => {
    const full = await get(`${FEED_PATH}/feed.json`);
    const head = await get(`${FEED_PATH}/feed.json`, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect(head.headers.get("etag")).toBe(full.headers.get("etag"));
  });

  it("serves at the root without a base path, and refuses a relative one", async () => {
    const res = await createFeedHandler(context)(
      new Request(`${ORIGIN}/.well-known/canton-asset-feed.json`),
    );
    expect(res.status).toBe(200);
    expect(() => createFeedHandler(context, { basePath: "cadf" })).toThrow(TypeError);
  });
});

describe("createFeedHandler with cors", () => {
  const url = (path: string) => `${ORIGIN}${path}`;

  it("lets a browser on another origin read documents, ETags and errors", async () => {
    const handler = createFeedHandler(context, { cors: true });
    for (const path of [`/${FEED_ID}/feed.json`, "/nope"]) {
      const res = await handler(new Request(url(path), { headers: { origin: "https://a.test" } }));
      expect(res.headers.get("access-control-allow-origin"), path).toBe("*");
      expect(res.headers.get("access-control-expose-headers"), path).toBe("ETag");
    }
  });

  it("answers the preflight a conditional GET needs", async () => {
    const res = await createFeedHandler(context, { cors: true })(
      new Request(url(`/${FEED_ID}/feed.json`), {
        method: "OPTIONS",
        headers: { "access-control-request-headers": "if-none-match" },
      }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, HEAD");
    expect(res.headers.get("access-control-allow-headers")).toBe("If-None-Match");
  });

  it("sets no CORS header and refuses OPTIONS unless asked", async () => {
    const handler = createFeedHandler(context);
    const res = await handler(new Request(url(`/${FEED_ID}/feed.json`)));
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect((await handler(new Request(url("/"), { method: "OPTIONS" }))).status).toBe(405);
  });
});

describe("routeFeedRequest", () => {
  it("answers null for a path that is not a feed route, so a framework can fall through", async () => {
    const query = new URLSearchParams();
    expect(await routeFeedRequest(context, { path: "/health", query })).toBeNull();
    const res = await routeFeedRequest(context, { path: `/${FEED_ID}/feed.json`, query });
    expect(res?.status).toBe(200);
  });

  it("rethrows an error that is not a FeedHttpError (the host's failure)", async () => {
    const broken: FeedServerContext = {
      ...context,
      reader: {
        ...context.reader,
        itemsAfter: async () => {
          throw new Error("database down");
        },
        newestSnapshotStart: async () => {
          throw new Error("database down");
        },
      },
    };
    await expect(
      routeFeedRequest(broken, { path: `/${FEED_ID}/feed.json`, query: new URLSearchParams() }),
    ).rejects.toThrow("database down");
  });
});

describe("parseFeedQuery", () => {
  it("reads since and limit", () => {
    expect(parseFeedQuery(new URLSearchParams("since=start&limit=10"))).toEqual({
      since: "start",
      limit: 10,
    });
    expect(parseFeedQuery(new URLSearchParams())).toEqual({});
  });
});

describe("handlers called directly", () => {
  it("refuse an archive date that is not a calendar date before the reader sees it", async () => {
    const seen: string[] = [];
    const watched: FeedServerContext = {
      ...context,
      reader: {
        ...context.reader,
        snapshotsOn: async (feedId, date) => {
          seen.push(date);
          return context.reader.snapshotsOn(feedId, date);
        },
      },
    };
    for (const date of ["2026-02-30", "../x", "2026-1-1"]) {
      await expect(archiveResponse(watched, FEED_ID, date)).rejects.toMatchObject({
        status: 400,
        code: "invalid_date",
      });
    }
    expect(seen).toEqual([]);
  });

  it("take the Fetch API's If-None-Match header as it is (string or null)", async () => {
    const req = new Request(`${ORIGIN}/`);
    const res = await feedJsonResponse(context, FEED_ID, {}, req.headers.get("if-none-match"));
    expect(res.status).toBe(200);
    const etag = res.headers.get("etag");
    const cached = await feedJsonResponse(context, FEED_ID, {}, etag);
    expect(cached.status).toBe(304);
  });
});

describe("paging configuration", () => {
  it.each([
    ["pageSize", 0],
    ["pageSize", Number.NaN],
    ["pageSize", -5],
    ["pageSize", 2.5],
    ["pageSize", MAX_PAGE_SIZE + 1],
    ["settleSeconds", Number.NaN],
    ["settleSeconds", -1],
    ["settleSeconds", Number.POSITIVE_INFINITY],
  ])("answers 503 host_misconfigured for %s %s", async (field, value) => {
    const bad: FeedServerContext = { ...context, config: { ...context.config, [field]: value } };
    for (const path of [`/${FEED_ID}/feed.json`, "/.well-known/canton-asset-feed.json"]) {
      const res = await routeFeedRequest(bad, { path, query: new URLSearchParams() });
      expect(res?.status, path).toBe(503);
      expect(await res?.json(), path).toMatchObject({ error: "host_misconfigured" });
    }
    await expect(feedJsonResponse(bad, FEED_ID, {})).rejects.toBeInstanceOf(FeedHttpError);
  });
});
