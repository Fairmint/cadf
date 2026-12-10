/**
 * Linear-time string helpers for text that comes from outside (URLs from a
 * feed's discovery document or an operator's argument, a remote Atom body).
 * Regexes like `/\/+$/`, `/\.json(\?.*)?$/` or `/<feed\b[^>]*xmlns=.../`
 * backtrack polynomially on adversarial input (CodeQL js/polynomial-redos),
 * so these do the same job with plain scans.
 */

/** `text` without its trailing `/` characters (same as `text.replace(/\/+$/, "")`). */
export function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0x2f) end--;
  return end === text.length ? text : text.slice(0, end);
}

/** Index of the last JavaScript line terminator in `text`, or -1 (what regex `.` does not match). */
function lastLineTerminator(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029) return i;
  }
  return -1;
}

/**
 * True when `url` names a `.json` document, optionally with a query
 * (same as `/\.json(\?.*)?$/.test(url)`).
 */
export function isJsonDocumentUrl(url: string): boolean {
  if (url.endsWith(".json")) return true;
  // `\?.*$`: the `?` and everything after it hold no line terminator.
  return url.slice(lastLineTerminator(url) + 1).includes(".json?");
}

/** `text` without one trailing `/` (same as `text.replace(/\/$/, "")`). */
export function withoutTrailingSlash(text: string): string {
  return text.endsWith("/") ? text.slice(0, -1) : text;
}

/** True when the character at `i` is not a regex word character (`\b` after a word character). */
function wordBoundaryAt(text: string, i: number): boolean {
  if (i >= text.length) return true;
  const c = text.charCodeAt(i);
  const word =
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;
  return !word;
}

const FEED_OPEN = "<feed";
const ATOM_XMLNS = 'xmlns="http://www.w3.org/2005/Atom"';

/**
 * True when a `<feed` start tag declares the Atom 1.0 namespace
 * (same as `/<feed\b[^>]*xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/.test(body)`).
 */
export function hasAtomFeedElement(body: string): boolean {
  let pos = 0;
  for (;;) {
    const start = body.indexOf(FEED_OPEN, pos);
    if (start === -1) return false;
    const afterName = start + FEED_OPEN.length;
    if (!wordBoundaryAt(body, afterName)) {
      pos = start + 1;
      continue;
    }
    const close = body.indexOf(">", afterName);
    const tagEnd = close === -1 ? body.length : close;
    // The namespace literal holds no `>`, so it must sit wholly inside this tag.
    if (body.slice(afterName, tagEnd).includes(ATOM_XMLNS)) return true;
    if (close === -1) return false;
    // Any later `<feed` before this `>` sees the same tag end and a subset of it.
    pos = tagEnd;
  }
}

const ENTRY_OPEN = "<entry";

/**
 * The `<id>` of each `<entry>`, in order, XML-unescaped and trimmed: the
 * first capture group of
 * `body.matchAll(/<entry\b[\s\S]*?<id>([\s\S]*?)<\/id>[\s\S]*?<\/entry>/g)`,
 * then `unescapeXml` and `trim`.
 */
export function atomEntryIds(body: string): string[] {
  const ids: string[] = [];
  let pos = 0;
  for (;;) {
    const start = body.indexOf(ENTRY_OPEN, pos);
    if (start === -1) return ids;
    if (!wordBoundaryAt(body, start + ENTRY_OPEN.length)) {
      pos = start + 1;
      continue;
    }
    // Lazy quantifiers take the first `<id>`, `</id>` and `</entry>` in turn.
    // If that chain fails from this start it fails from every later one too.
    const idOpen = body.indexOf("<id>", start + ENTRY_OPEN.length);
    if (idOpen === -1) return ids;
    const idClose = body.indexOf("</id>", idOpen + 4);
    if (idClose === -1) return ids;
    const entryClose = body.indexOf("</entry>", idClose + 5);
    if (entryClose === -1) return ids;
    ids.push(unescapeXml(body.slice(idOpen + 4, idClose)).trim());
    pos = entryClose + "</entry>".length;
  }
}

/** Replaces the five predefined XML entities; `&amp;` last, so `&amp;lt;` stays `&lt;`. */
export function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
