/**
 * The one network seam of the consumer: an injectable `fetch`. The default
 * is the platform's `globalThis.fetch` (browsers, workers, Node.js 22+), and
 * a caller passes its own for proxies, retries, credentials-free CORS
 * settings or tests. Every document is parsed strictly (SPEC.md 1): a
 * duplicate member name or a JSON number rejects it.
 */
import { type JsonValue, parseStrictJson } from "../core/canonical-json.js";

/** The part of a `fetch` `Response` the consumer reads. */
export interface FetchResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The part of `fetch` the consumer calls: GET with request headers. */
export type FetchLike = (
  url: string,
  init: { method: "GET"; headers: Record<string, string> },
) => Promise<FetchResponse>;

/** Options every network call of the consumer takes. */
export interface FetchOptions {
  /** Default: `globalThis.fetch`. */
  fetch?: FetchLike;
}

/** A JSON object, as parsed from a CADF document. */
export type JsonObject = { [key: string]: JsonValue };

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A document the consumer could not fetch or read; `status` is the HTTP status, when there was one. */
export class ConsumerError extends Error {
  constructor(
    message: string,
    readonly url: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "ConsumerError";
  }
}

export function fetchOf(options: FetchOptions | undefined): FetchLike {
  if (options?.fetch) return options.fetch;
  if (typeof globalThis.fetch !== "function")
    throw new Error("no fetch on this platform: pass one in the options");
  // Called as a method of globalThis, looked up at call time: a detached
  // `fetch` can throw "Illegal invocation" in browsers and workers, and a
  // fetch installed or replaced later (a polyfill, a test stub) is honored.
  return (url, init) => globalThis.fetch(url, init);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** GET `url` and parse the body strictly. `304` returns null; any other non-200 status throws. */
export async function getJson(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ value: JsonValue; response: FetchResponse } | null> {
  let response: FetchResponse;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
    });
  } catch (e) {
    throw new ConsumerError(`could not reach ${url}: ${errorText(e)}`, url);
  }
  if (response.status === 304) return null;
  if (response.status !== 200)
    throw new ConsumerError(`${url} answered HTTP ${response.status}`, url, response.status);
  const text = await response.text();
  try {
    return { value: parseStrictJson(text), response };
  } catch (e) {
    throw new ConsumerError(
      `${url} is not a CADF JSON document (no duplicate members, no numbers): ${errorText(e)}`,
      url,
      response.status,
    );
  }
}
