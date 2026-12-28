/**
 * The one network seam of the consumer: an injectable `fetch`. The default
 * is the platform's `globalThis.fetch` (browsers, workers, Node.js 22+), and
 * a caller passes its own for proxies, retries, a host allowlist, CORS
 * settings or tests. Every try has a deadline (`timeoutMs`) and can be
 * cancelled (`signal`), a failure that may pass is tried again (`retries`), and
 * a body past `maxBodyBytes` is refused. Every document is parsed strictly (SPEC.md 1): a
 * duplicate member name or a JSON number rejects it.
 */
import { type JsonValue, parseCountedJson } from "../core/canonical-json.js";
import {
  BodyTooLargeError,
  checkRequestLimits,
  DEFAULT_MAX_BODY_BYTES,
  discardBody,
  htmlHint,
  isInvalidUrlError,
  isRetryStatus,
  maxValuesOf,
  readBody,
  requestErrorText,
  retryAfterMs,
  untilAborted,
  withRetries,
} from "../internal/request.js";
import { errorText } from "../internal/util.js";

/** The part of a `fetch` `Response` the consumer reads. */
export interface FetchResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  /**
   * The body as a web stream, as `fetch` gives it: it is read piece by piece
   * and dropped at `maxBodyBytes`. Anything else, or none, and `text()` is
   * read instead and checked afterwards.
   */
  readonly body?: unknown;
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
  /** Deadline of each try, body included, in milliseconds. Default 30 000; `Infinity` for none. */
  timeoutMs?: number;
  /**
   * How many more times a request is tried when it got no answer, or 429, 502,
   * 503 or 504, waiting about 0.5 then 1 second in between, or as long as
   * `Retry-After` says. Any other answer is final. Default 2; 0 for none.
   */
  retries?: number;
  /**
   * The longest wait before a retry, in milliseconds. A `Retry-After` past it
   * is not waited for: the call fails and its `ConsumerError.retryAfterMs`
   * says how long the host asked for. Default 30 000.
   */
  maxRetryDelayMs?: number;
  /**
   * The largest body read, in bytes after decompression. Default 64 MiB. A body
   * of more than about 2 million JSON values is refused too, unless it is larger.
   */
  maxBodyBytes?: number;
  /** Waits before a retry; for tests. Default a timer. */
  sleep?: (ms: number) => Promise<void>;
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
  /** How long the host asked to wait (`Retry-After`), in milliseconds, when it did. */
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    readonly url: string,
    readonly status: number | null = null,
    details: { readonly cause?: unknown; readonly retryAfterMs?: number | null } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "ConsumerError";
    this.retryAfterMs = details.retryAfterMs ?? null;
  }
}

/** The members of `options` that are `FetchOptions`, to hand on to the calls it makes. */
export function fetchOptionsOf(options: FetchOptions): FetchOptions {
  const { fetch, signal, timeoutMs, retries, maxRetryDelayMs, maxBodyBytes, sleep } = options;
  return {
    ...(fetch !== undefined ? { fetch } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(maxRetryDelayMs !== undefined ? { maxRetryDelayMs } : {}),
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(sleep !== undefined ? { sleep } : {}),
  };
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
  try {
    return await untilAborted(signal, () => work(signal));
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", forward);
  }
}

/** A body read and parsed. */
export interface JsonAnswer {
  readonly value: JsonValue;
  /** How many JSON values it holds, nested ones included. */
  readonly values: number;
  /** Its length in characters. */
  readonly length: number;
  readonly response: FetchResponse;
}

/**
 * GET `url` and parse the body strictly. `304` returns null; any other
 * non-200 status, an unreachable host, the deadline and an abort throw a
 * `ConsumerError`, once the retries are used up. `numbers: "allow"` is for
 * another party's JSON (Scan), not a CADF document.
 */
export async function getJson(
  url: string,
  options: FetchOptions | undefined,
  headers: Record<string, string> = {},
  numbers?: "allow",
): Promise<JsonAnswer | null> {
  const fetchImpl = fetchOf(options);
  checkRequestLimits(options ?? {});
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const read = () =>
    withDeadline(url, options, timeoutMs, async (signal) => {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json", ...headers },
        signal,
      });
      if (response.status === 200)
        return {
          response,
          text: await readBody(response, options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
        };
      discardBody(response.body);
      return { response, text: null };
    });
  const waitAsked = (response: FetchResponse) => retryAfterMs(response.headers.get("retry-after"));
  let got: { response: FetchResponse; text: string | null };
  try {
    got = await withRetries(options ?? {}, read, (outcome) => {
      if ("value" in outcome)
        return isRetryStatus(outcome.value.response.status)
          ? { afterMs: waitAsked(outcome.value.response) }
          : null;
      const { error } = outcome;
      const final =
        error instanceof ConsumerError ||
        error instanceof BodyTooLargeError ||
        isInvalidUrlError(error);
      return final ? null : { afterMs: null };
    });
  } catch (e) {
    if (e instanceof ConsumerError) throw e;
    if (options?.signal?.aborted)
      throw new ConsumerError(`aborted: ${errorText(options.signal.reason)}`, url);
    if (e instanceof BodyTooLargeError) throw new ConsumerError(`${url}: ${e.message}`, url, 200);
    throw new ConsumerError(`could not reach ${url}: ${requestErrorText(e)}`, url, null, {
      cause: e,
    });
  }
  const { response, text } = got;
  if (response.status === 304) return null;
  if (text === null)
    throw new ConsumerError(`${url} answered HTTP ${response.status}`, url, response.status, {
      retryAfterMs: waitAsked(response),
    });
  try {
    const parsed = parseCountedJson(text, numbers ? { numbers } : {}, maxValuesOf(text.length));
    return { ...parsed, length: text.length, response };
  } catch (e) {
    throw new ConsumerError(
      `${url} is not a ${numbers ? "JSON document" : "CADF JSON document (no duplicate members, no numbers)"}: ${errorText(e)}${htmlHint(text)}`,
      url,
      response.status,
      { cause: e },
    );
  }
}
