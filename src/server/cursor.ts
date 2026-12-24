/**
 * Feed cursors (SPEC.md 9.2). A cursor is opaque to consumers and matches
 * `^[A-Za-z0-9_-]{1,512}$`. `start` is the position before the first item
 * ever published, so `?since=start` walks the whole history. Any other cursor
 * is base64url of `v1|<published_at>|<as_of>|<revision>|<leaf index>`: the
 * last item a page served.
 */
import { fromBase64, toBase64, utf8 } from "../core/bytes.js";
import { START_CURSOR } from "../internal/protocol.js";
import type { FeedPosition } from "./reader.js";
import { isUtcTimestamp } from "./time.js";

export { START_CURSOR };

export const CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;
const BODY_RE =
  /^v1\|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\|([1-9]\d{0,8})\|(-1|0|[1-9]\d{0,8})$/;

export function encodeCursor(position: FeedPosition): string {
  const body = [
    "v1",
    position.publishedAt,
    position.asOf,
    String(position.revision),
    String(position.leafIndex),
  ].join("|");
  return toBase64(utf8(body)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The text of base64url `cursor`, or null when it is not canonical base64url. */
function cursorBody(cursor: string): string | null {
  const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return new TextDecoder().decode(
      fromBase64(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")),
    );
  } catch {
    return null;
  }
}

/** The position a cursor names; null for `start`. Throws `CursorError` on anything else. */
export function decodeCursor(cursor: string): FeedPosition | null {
  if (cursor === START_CURSOR) return null;
  if (!CURSOR_RE.test(cursor)) throw new CursorError();
  const m = BODY_RE.exec(cursorBody(cursor) ?? "");
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) throw new CursorError();
  // A reader may cast both fields (a database does), so an impossible date must stop here.
  if (!isUtcTimestamp(m[1]) || !isUtcTimestamp(m[2])) throw new CursorError();
  const position: FeedPosition = {
    publishedAt: m[1],
    asOf: m[2],
    revision: Number(m[3]),
    leafIndex: Number(m[4]),
  };
  // Only cursors this service issued: re-encoding must give the same text.
  if (encodeCursor(position) !== cursor) throw new CursorError();
  return position;
}

export class CursorError extends Error {
  constructor() {
    super("since is not a cursor this feed issued");
    this.name = "CursorError";
  }
}
