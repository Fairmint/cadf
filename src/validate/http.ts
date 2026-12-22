/**
 * The HTTP surface `cadf validate` needs: GET with request headers, the
 * status, response headers and the body as text. Tests pass their own client;
 * the default uses the platform `fetch`.
 */
import {
  BodyTooLargeError,
  checkRequestLimits,
  DEFAULT_MAX_BODY_BYTES,
  discardBody,
  isInvalidUrlError,
  isRetryStatus,
  readBody,
  retryAfterMs,
  untilAborted,
  withRetries,
} from "../internal/request.js";

export interface HttpResponse {
  status: number;
  /** A response header by case-insensitive name, or null. */
  header(name: string): string | null;
  /** The body as text; `fetchHttpClient` leaves it empty for a 429, 502, 503 or 504. */
  body: string;
}

export interface HttpClient {
  /**
   * `options.signal` is the run's (`ValidateOptions.signal`), when it has one.
   * A client may ignore it: the run then stops once the request ends.
   */
  get(
    url: string,
    headers?: Readonly<Record<string, string>>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<HttpResponse>;
}

/** The part of `fetch` the default client calls; the platform's fits. */
export type ValidateFetch = (
  url: string,
  init: {
    method: "GET";
    headers: Record<string, string>;
    redirect: "follow" | "error";
    signal: AbortSignal;
  },
) => Promise<{
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  readonly body?: unknown;
}>;

export interface FetchHttpClientOptions {
  /** Deadline of each try, body included. Default 30 seconds; `Infinity` for none. */
  timeoutMs?: number;
  /** Sent as `User-Agent`. Default `cadf-validate`; a generic client name, never a person's details. */
  userAgent?: string;
  /** Default: `globalThis.fetch`. */
  fetch?: ValidateFetch;
  /** Cancels every request of the client. */
  signal?: AbortSignal;
  /**
   * How many more times a request is tried when it got no answer, or 429, 502,
   * 503 or 504, waiting about 0.5 then 1 second in between, or as long as
   * `Retry-After` says. Any other answer is a result. Default 2; 0 for none.
   */
  retries?: number;
  /** The longest wait before a retry; a longer `Retry-After` is not waited for. Default 30 seconds. */
  maxRetryDelayMs?: number;
  /** The largest body read, in bytes after decompression. Default 64 MiB. */
  maxBodyBytes?: number;
  /** `error` refuses a redirect instead of following it. Default `follow`. */
  redirect?: "follow" | "error";
  /** Waits before a retry; for tests. Default a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** An `HttpClient` over the platform `fetch` (Node 18+, Bun, browsers), or over `options.fetch`. */
export function fetchHttpClient(options: FetchHttpClientOptions = {}): HttpClient {
  checkRequestLimits(options);
  const { timeoutMs = 30_000, userAgent = "cadf-validate", redirect = "follow" } = options;
  const doFetch: ValidateFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  return {
    async get(url, headers = {}, call = {}) {
      const stops = [options.signal, call.signal].filter((x) => x !== undefined);
      const stop = stops.length > 1 ? AbortSignal.any(stops) : stops[0];
      const attempt = async (): Promise<HttpResponse> => {
        stop?.throwIfAborted();
        const limits = [
          ...(stop ? [stop] : []),
          ...(Number.isFinite(timeoutMs) ? [AbortSignal.timeout(timeoutMs)] : []),
        ];
        const signal = AbortSignal.any(limits);
        return untilAborted(signal, async () => {
          const res = await doFetch(url, {
            method: "GET",
            headers: { accept: "application/json", "user-agent": userAgent, ...headers },
            redirect,
            signal,
          });
          const answer = { status: res.status, header: (name: string) => res.headers.get(name) };
          if (isRetryStatus(res.status)) {
            // The page of a host that is down says nothing, and its size must not stop the retry.
            discardBody(res.body);
            return { ...answer, body: "" };
          }
          const body = await readBody(res, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
          return { ...answer, body };
        });
      };
      return withRetries({ ...options, ...(stop ? { signal: stop } : {}) }, attempt, (outcome) => {
        if ("value" in outcome)
          return isRetryStatus(outcome.value.status)
            ? { afterMs: retryAfterMs(outcome.value.header("retry-after")) }
            : null;
        const { error } = outcome;
        return error instanceof BodyTooLargeError || isInvalidUrlError(error)
          ? null
          : { afterMs: null };
      });
    },
  };
}
