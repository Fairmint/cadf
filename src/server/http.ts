/**
 * Responses with a strong `ETag` (SHA-256 of the body) and `304 Not Modified`
 * on a matching `If-None-Match` (SPEC.md 9.2), so a poll costs one request
 * when nothing changed.
 */
import { createHash } from "node:crypto";

export const CONTENT_TYPE = {
  json: "application/json; charset=utf-8",
  atom: "application/atom+xml; charset=utf-8",
} as const;

/** Feed pages and discovery change when a snapshot is published; archived documents rarely. */
export const CACHE_CONTROL = {
  feed: "public, max-age=60",
  document: "public, max-age=300",
} as const;

export function strongEtag(body: string): string {
  return `"${createHash("sha256").update(body, "utf8").digest("hex")}"`;
}

/** RFC 9110 13.1.2: `*`, or any listed tag equal under weak comparison. */
export function ifNoneMatchHits(header: string | undefined | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const bare = etag.replace(/^W\//, "");
  return header
    .split(",")
    .map((t) => t.trim().replace(/^W\//, ""))
    .some((t) => t === bare);
}

export function documentResponse(
  ifNoneMatch: string | undefined | null,
  body: string,
  contentType: string,
  cacheControl: string,
): Response {
  const etag = strongEtag(body);
  // CORS and rate limits belong to the host that serves these responses.
  const headers = { etag, "cache-control": cacheControl };
  if (ifNoneMatchHits(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers: { ...headers, "content-type": contentType } });
}
