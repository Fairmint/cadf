/**
 * The one network seam of the consumer: an injectable `fetch`. The default
 * is the platform's `globalThis.fetch` (browsers, workers, Node.js 22+), and
 * a caller passes its own for proxies, retries, a host allowlist, CORS
 * settings or tests. Every request has a deadline (`timeoutMs`) and can be
 * cancelled (`signal`). Every document is parsed strictly (SPEC.md 1): a
 * duplicate member name or a JSON number rejects it.
 */
import { type JsonValue, parseStrictJson } from "../core/canonical-json.js";
import { errorText } from "../internal/util.js";

/** The part of a `fetch` `Response` the consumer reads. */
export interface FetchResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/**
 * The part of `fetch` the consumer calls: GET with request headers and an
 * abort signal. An implementation that ignores `signal` still stops being
 * waited for at the deadline.
 */
export type FetchLike = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<FetchResponse>;

/** Options every network call of the consumer takes. */
export interface FetchOptions {
  /** Default: `globalThis.fetch`. */
  fetch?: FetchLike;
  /** Cancels every request of the call; it then throws a `ConsumerError`. */
  signal?: AbortSignal;
  /** Deadline of each request, body included, in milliseconds. Default 30 000; `Infinity` for none. */
  timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A JSON object, as parsed from a CADF document. */
export type JsonObject = { [key: string]: JsonValue };

export function isJsonObject(value: unknown): value is JsonObject {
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

/** Throws a `ConsumerError` when `options.signal` was aborted. */
export function throwIfAborted(options: FetchOptions | undefined, url: string): void {
  if (options?.signal?.aborted)
    throw new ConsumerError(`aborted: ${errorText(options.signal.reason)}`, url);
}

/**
 * Runs `work` with a signal that aborts at the deadline or with the caller's
 * signal, and stops waiting for `work` then, even if it ignores the signal.
 */
async function withDeadline<T>(
  url: string,
  options: FetchOptions | undefined,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  throwIfAborted(options, url);
  const controller = new AbortController();
  const signal = controller.signal;
  // setTimeout fires at once past 2^31 - 1 ms; a longer (or infinite) deadline has no timer.
  const timer =
    timeoutMs <= MAX_TIMER_MS
      ? setTimeout(() => controller.abort(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs)
      : undefined;
  const callerSignal = options?.signal;
  const forward = (): void => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", forward, { once: true });
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work(signal), aborted]);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", forward);
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * GET `url` and parse the body strictly. `304` returns null; any other
 * non-200 status, an unreachable host, the deadline and an abort throw a
 * `ConsumerError`. `numbers: "allow"` is for another party's JSON (Scan), not a CADF document.
 */
export async function getJson(
  url: string,
  options: FetchOptions | undefined,
  headers: Record<string, string> = {},
  numbers?: "allow",
): Promise<{ value: JsonValue; response: FetchResponse } | null> {
  const fetchImpl = fetchOf(options);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!(timeoutMs > 0))
    throw new TypeError(`timeoutMs must be a positive number of milliseconds, not ${timeoutMs}`);
  let got: { response: FetchResponse; text: string | null };
  try {
    got = await withDeadline(url, options, timeoutMs, async (signal) => {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json", ...headers },
        signal,
      });
      return { response, text: response.status === 200 ? await response.text() : null };
    });
  } catch (e) {
    if (e instanceof ConsumerError) throw e;
    if (options?.signal?.aborted)
      throw new ConsumerError(`aborted: ${errorText(options.signal.reason)}`, url);
    throw new ConsumerError(`could not reach ${url}: ${errorText(e)}`, url);
  }
  const { response, text } = got;
  if (response.status === 304) return null;
  if (text === null)
    throw new ConsumerError(`${url} answered HTTP ${response.status}`, url, response.status);
  try {
    return { value: parseStrictJson(text, numbers ? { numbers } : {}), response };
  } catch (e) {
    throw new ConsumerError(
      numbers
        ? `${url} is not a JSON document: ${errorText(e)}`
        : `${url} is not a CADF JSON document (no duplicate members, no numbers): ${errorText(e)}`,
      url,
      response.status,
    );
  }
}
