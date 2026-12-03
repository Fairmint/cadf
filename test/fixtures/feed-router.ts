/**
 * The smallest host for `src/server`: routes a request path to the handlers,
 * checks request syntax the way a host must (calendar date, cursor
 * characters, `limit` range) and maps `FeedHttpError` to a JSON error body.
 * The validator tests and the server tests both serve through it, so they
 * exercise the shipped handlers.
 */
import {
  archiveResponse,
  discoveryResponse,
  FeedHttpError,
  type FeedServerContext,
  feedAtomResponse,
  feedJsonResponse,
  isCalendarDate,
  keyResponse,
  MAX_PAGE_SIZE,
  methodologyResponse,
} from "../../src/server/index.js";

const SINCE_RE = /^[A-Za-z0-9_-]{1,512}$/;
const METHODOLOGY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: code, message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function feedQuery(query: URLSearchParams): { since?: string; limit?: number } | Response {
  const out: { since?: string; limit?: number } = {};
  const since = query.get("since");
  if (since !== null) {
    if (!SINCE_RE.test(since)) return errorResponse(400, "bad_request", "since is malformed");
    out.since = since;
  }
  const limit = query.get("limit");
  if (limit !== null) {
    const n = Number(limit);
    if (!/^\d+$/.test(limit) || n < 1 || n > MAX_PAGE_SIZE) {
      return errorResponse(400, "bad_request", `limit must be from 1 to ${MAX_PAGE_SIZE}`);
    }
    out.limit = n;
  }
  return out;
}

/** Serves one request against `ctx`. `path` is relative to the feed root. */
export async function routeFeedRequest(
  ctx: FeedServerContext,
  path: string,
  query: URLSearchParams,
  ifNoneMatch: string | undefined,
): Promise<Response> {
  try {
    if (path === "/.well-known/canton-asset-feed.json") {
      return await discoveryResponse(ctx, ifNoneMatch);
    }
    if (path === "/feed.json" || path === "/feed.atom") {
      const q = feedQuery(query);
      if (q instanceof Response) return q;
      return path === "/feed.json"
        ? await feedJsonResponse(ctx, q, ifNoneMatch)
        : await feedAtomResponse(ctx, q, ifNoneMatch);
    }
    const archive = /^\/archive\/([^/]+)$/.exec(path);
    if (archive?.[1] !== undefined) {
      if (!isCalendarDate(archive[1])) {
        return errorResponse(400, "bad_request", "not a calendar date");
      }
      return await archiveResponse(ctx, archive[1], ifNoneMatch);
    }
    const methodology = /^\/methodology\/([^/]+)$/.exec(path);
    if (methodology?.[1] !== undefined) {
      const name = decodeURIComponent(methodology[1]);
      if (!METHODOLOGY_NAME_RE.test(name)) {
        return errorResponse(400, "bad_request", "not a methodology name");
      }
      return await methodologyResponse(ctx, name, ifNoneMatch);
    }
    const key = /^\/keys\/([^/]+)$/.exec(path);
    if (key?.[1] !== undefined) {
      return await keyResponse(ctx, decodeURIComponent(key[1]), ifNoneMatch);
    }
    return errorResponse(404, "not_found", "no such route");
  } catch (error) {
    if (error instanceof FeedHttpError)
      return errorResponse(error.status, error.code, error.message);
    throw error;
  }
}
