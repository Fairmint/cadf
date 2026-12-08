/**
 * Request routing for the public feed routes: request syntax checks, the
 * route table and `FeedHttpError` mapping, so a host serves a whole feed in
 * one line on any Fetch API runtime (Workers, Deno, Bun, Node 22+, Hono,
 * Next.js route handlers):
 *
 * ```ts
 * export default { fetch: createFeedHandler(host) };
 * ```
 *
 * A framework that has its own fallthrough calls `routeFeedRequest`, which
 * answers `null` for a path that is not a feed route.
 */
import { MAX_LOG_PAGE_SIZE, MAX_PAGE_SIZE } from "./config.js";
import { type FeedHost, FeedHttpError, type FeedServerContext } from "./context.js";
import { CURSOR_RE } from "./cursor.js";
import {
  archiveResponse,
  discoveryResponse,
  feedAtomResponse,
  feedJsonResponse,
  keyResponse,
  logConsistencyResponse,
  logResponse,
  methodologyResponse,
} from "./handlers.js";
import { CONTENT_TYPE } from "./http.js";
import { isMethodologyName } from "./sources.js";
import { isCalendarDate } from "./time.js";

const LIMIT_RE = /^[0-9]{1,4}$/;

/**
 * The `since` and `limit` of a feed page request, checked: `since` is at most
 * 512 `[A-Za-z0-9_-]` characters, `limit` an integer from 1 to
 * `MAX_PAGE_SIZE` in plain digits. Throws `FeedHttpError` 400 otherwise.
 */
export function parseFeedQuery(query: URLSearchParams): { since?: string; limit?: number } {
  const out: { since?: string; limit?: number } = {};
  const since = query.get("since");
  if (since !== null) {
    if (!CURSOR_RE.test(since))
      throw new FeedHttpError(400, "invalid_cursor", "since is malformed");
    out.since = since;
  }
  const limit = query.get("limit");
  if (limit !== null) {
    const n = Number(limit);
    if (!LIMIT_RE.test(limit) || n < 1 || n > MAX_PAGE_SIZE) {
      throw new FeedHttpError(
        400,
        "invalid_limit",
        `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`,
      );
    }
    out.limit = n;
  }
  return out;
}

const INDEX_RE = /^(0|[1-9][0-9]{0,14})$/;

/** A query parameter as a non-negative integer in plain digits, or 400 `invalid_<name>`. */
function indexParam(
  query: URLSearchParams,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const text = query.get(name);
  if (text === null) return undefined;
  const n = Number(text);
  if (!INDEX_RE.test(text) || n < min || n > max)
    throw new FeedHttpError(
      400,
      `invalid_${name}`,
      `${name} must be an integer from ${min} to ${max}`,
    );
  return n;
}

/**
 * The `start` and `limit` of a log page request: `start` a non-negative
 * integer, `limit` one from 1 to `MAX_LOG_PAGE_SIZE`. Throws `FeedHttpError`
 * 400 `invalid_start` or `invalid_limit` otherwise.
 */
export function parseLogQuery(query: URLSearchParams): { start?: number; limit?: number } {
  const start = indexParam(query, "start", 0, Number.MAX_SAFE_INTEGER);
  const limit = indexParam(query, "limit", 1, MAX_LOG_PAGE_SIZE);
  return { ...(start === undefined ? {} : { start }), ...(limit === undefined ? {} : { limit }) };
}

/** The required `from` of a consistency request, or 400 `invalid_from`. */
function parseConsistencyFrom(query: URLSearchParams): number {
  const from = indexParam(query, "from", 1, Number.MAX_SAFE_INTEGER);
  if (from === undefined) throw new FeedHttpError(400, "invalid_from", "from is required");
  return from;
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ error: code, message }), {
    status,
    headers: { "content-type": CONTENT_TYPE.json, "cache-control": "no-store", ...headers },
  });
}

/** The JSON error body a host answers a `FeedHttpError` with: `{ error, message }`. */
export function feedErrorResponse(error: FeedHttpError): Response {
  return errorResponse(error.status, error.code, error.message);
}

function segment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new FeedHttpError(400, "invalid_path", "the path has a malformed percent-encoding");
  }
}

export interface FeedRequest {
  /** The path relative to the base URL, starting with `/`. */
  path: string;
  query: URLSearchParams;
  /** The `If-None-Match` request header, if any. */
  ifNoneMatch?: string | null;
}

/**
 * Serves one GET request against `host`, or answers `null` when `path` is not
 * a feed route. A request that is a feed route but malformed or refused gets
 * its JSON error response (`feedErrorResponse`). Any other error is thrown:
 * it is the host's failure (a reader that cannot reach its database).
 */
export async function routeFeedRequest(
  host: FeedHost | FeedServerContext,
  request: FeedRequest,
): Promise<Response | null> {
  const { path, query } = request;
  const ifNoneMatch = request.ifNoneMatch ?? null;
  try {
    if (path === "/.well-known/canton-asset-feed.json") {
      return await discoveryResponse(host, ifNoneMatch);
    }
    const methodology = /^\/methodology\/([^/]+)$/.exec(path);
    if (methodology?.[1] !== undefined) {
      const name = segment(methodology[1]);
      if (!isMethodologyName(name)) {
        throw new FeedHttpError(400, "invalid_path", "not a methodology name");
      }
      return await methodologyResponse(host, name, ifNoneMatch);
    }
    const key = /^\/keys\/([^/]+)$/.exec(path);
    if (key?.[1] !== undefined) {
      return await keyResponse(host, segment(key[1]), ifNoneMatch);
    }
    const feed = /^\/([^/]+)\/(feed\.json|feed\.atom)$/.exec(path);
    if (feed?.[1] !== undefined) {
      const feedId = segment(feed[1]);
      const q = parseFeedQuery(query);
      return feed[2] === "feed.json"
        ? await feedJsonResponse(host, feedId, q, ifNoneMatch)
        : await feedAtomResponse(host, feedId, q, ifNoneMatch);
    }
    const log = /^\/([^/]+)\/log$/.exec(path);
    if (log?.[1] !== undefined) {
      return await logResponse(host, segment(log[1]), parseLogQuery(query), ifNoneMatch);
    }
    const consistency = /^\/([^/]+)\/log\/consistency$/.exec(path);
    if (consistency?.[1] !== undefined) {
      const from = parseConsistencyFrom(query);
      return await logConsistencyResponse(host, segment(consistency[1]), from, ifNoneMatch);
    }
    const archive = /^\/([^/]+)\/archive\/([^/]+)$/.exec(path);
    if (archive?.[1] !== undefined && archive[2] !== undefined) {
      const date = segment(archive[2]);
      if (!isCalendarDate(date)) {
        throw new FeedHttpError(400, "invalid_date", `${date} is not a calendar date`);
      }
      return await archiveResponse(host, segment(archive[1]), date, ifNoneMatch);
    }
    return null;
  } catch (error) {
    if (error instanceof FeedHttpError) return feedErrorResponse(error);
    throw error;
  }
}

export interface FeedHandlerOptions {
  /**
   * The path the base URL is served under, for example `/cadf` for
   * `https://example.com/cadf`. Default: the root.
   */
  basePath?: string;
  /**
   * Let a browser on any origin read the feed: every response allows any
   * origin and exposes `ETag`, and a CORS preflight (`OPTIONS`) is answered.
   * The feed is public and read without credentials, so `*` is safe. Default
   * false: a host that sets CORS itself (or serves no browser) leaves it off.
   */
  cors?: boolean;
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "ETag",
};

const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  "access-control-allow-methods": "GET, HEAD",
  "access-control-allow-headers": "If-None-Match",
  "access-control-max-age": "86400",
};

/**
 * A Fetch API handler for every public route of `host`: GET and HEAD only
 * (405 otherwise), 404 `not_found` for any other path, and a JSON error body
 * for a refused request. An error that is not a refusal (a reader that
 * cannot reach its database) rejects, and the runtime answers 500.
 */
export function createFeedHandler(
  host: FeedHost | FeedServerContext,
  options: FeedHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  if (basePath !== "" && !basePath.startsWith("/")) {
    throw new TypeError(`basePath must start with "/": ${basePath}`);
  }
  const cors = options.cors === true;
  const serve = async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "only GET and HEAD are served", {
        allow: "GET, HEAD",
      });
    }
    const url = new URL(request.url);
    const inBase =
      basePath === "" || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
    const res = inBase
      ? await routeFeedRequest(host, {
          path: url.pathname.slice(basePath.length),
          query: url.searchParams,
          ifNoneMatch: request.headers.get("if-none-match"),
        })
      : null;
    const out = res ?? errorResponse(404, "not_found", "no such route");
    if (request.method === "HEAD") {
      return new Response(null, { status: out.status, headers: out.headers });
    }
    return out;
  };
  if (!cors) return serve;
  return async (request) => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: PREFLIGHT_HEADERS });
    }
    const res = await serve(request);
    for (const [name, value] of Object.entries(CORS_HEADERS)) res.headers.set(name, value);
    return res;
  };
}
