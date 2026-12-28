/**
 * What the consumer's and the validator's HTTP clients share: which failures
 * are worth another try and how long to wait, reading a body up to a size
 * limit, and naming why a request failed. Not part of the public API.
 */
import { errorText, isRecord } from "./util.js";

/** Tries after the first one, by default. */
export const DEFAULT_RETRIES = 2;
/** The longest wait before a retry, by default: a host cannot park a reader with `Retry-After`. */
export const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
/** The largest body read, by default. A 10,000-entry log page and an archive date are a few MB. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;

/** A large CADF document has more text than this per JSON value, nested ones included. */
export const MIN_VALUE_BYTES = 32;

/**
 * The most JSON values read from a body of this length: about 2 million, or more
 * for a caller that allows larger bodies. An empty value takes far more memory than
 * its text, so a size limit alone does not stop a body made of them.
 */
export function maxValuesOf(length: number): number {
  return Math.floor(Math.max(length, DEFAULT_MAX_BODY_BYTES) / MIN_VALUE_BYTES);
}

/** Statuses that say "later", never "wrong": nothing else a host answers is asked again. */
const RETRY_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);
const FIRST_DELAY_MS = 500;

export function isRetryStatus(status: number): boolean {
  return RETRY_STATUSES.has(status);
}

/** How a request is tried again; the public option types repeat these members with their docs. */
export interface RetryOptions {
  retries?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

/** Throws a `TypeError` for limits no request could be made with, before one is. */
export function checkRequestLimits(options: {
  timeoutMs?: number;
  retries?: number;
  maxRetryDelayMs?: number;
  maxBodyBytes?: number;
}): void {
  const { timeoutMs = 1, retries = 0, maxRetryDelayMs = 0, maxBodyBytes = 1 } = options;
  if (!(timeoutMs > 0))
    throw new TypeError(`timeoutMs must be a positive number of milliseconds, not ${timeoutMs}`);
  if (!(Number.isInteger(retries) && retries >= 0))
    throw new TypeError(`retries must be a whole number, 0 or more, not ${retries}`);
  if (!(maxRetryDelayMs >= 0))
    throw new TypeError(`maxRetryDelayMs must be 0 or more milliseconds, not ${maxRetryDelayMs}`);
  if (!(maxBodyBytes > 0))
    throw new TypeError(`maxBodyBytes must be a positive number of bytes, not ${maxBodyBytes}`);
}

/** `Retry-After` (seconds or an HTTP date) as milliseconds from now, or null. */
export function retryAfterMs(value: string | null): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^[0-9]{1,9}$/.test(text)) return Number(text) * 1000;
  // `Date.parse` reads a bare number as a year, so only a text with a weekday or month is a date.
  const at = /[A-Za-z]/.test(text) ? Date.parse(text) : Number.NaN;
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

/** 500 ms, doubled at each try, with jitter so that many readers do not come back at once. */
function backoffMs(tried: number): number {
  return Math.round(FIRST_DELAY_MS * 2 ** tried * (0.5 + Math.random() / 2));
}

/** Waits `ms`, or until `signal` aborts. */
async function pause(ms: number, { sleep, signal }: RetryOptions): Promise<void> {
  if (signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = (): void => {};
  const aborted = new Promise<void>((resolve) => {
    stop = resolve;
    signal?.addEventListener("abort", stop, { once: true });
  });
  const waited = sleep
    ? sleep(ms)
    : new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });
  try {
    await Promise.race([waited, aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** What `work` gives, or a rejection as soon as `signal` aborts, even when `work` ignores it. */
export async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** What a try gave: a value (any status a host answered), or what it threw. */
export type Outcome<T> = { readonly value: T } | { readonly error: unknown };

/**
 * Runs `attempt` again while `retry` says its outcome is worth it, at most
 * `retries` more times. `retry` returns null for a final outcome, else the
 * `Retry-After` it came with. A `Retry-After` past `maxRetryDelayMs` is not
 * waited for: the outcome stands, and the caller reports how long to wait.
 */
export async function withRetries<T>(
  options: RetryOptions,
  attempt: () => Promise<T>,
  retry: (outcome: Outcome<T>) => { afterMs: number | null } | null,
): Promise<T> {
  const retries = options.retries ?? DEFAULT_RETRIES;
  const longest = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  for (let tried = 0; ; tried++) {
    let outcome: Outcome<T>;
    try {
      outcome = { value: await attempt() };
    } catch (error) {
      outcome = { error };
    }
    const again = tried < retries && !options.signal?.aborted ? retry(outcome) : null;
    if (again === null || (again.afterMs ?? 0) > longest) {
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    }
    await pause(Math.min(longest, Math.max(again.afterMs ?? 0, backoffMs(tried))), options);
  }
}

/** A body past the size limit; never tried again. */
export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`the body is larger than ${maxBytes} bytes (maxBodyBytes)`);
    this.name = "BodyTooLargeError";
  }
}

/** The part of a web stream's reader used here; a `fetch` may answer with any other body, or none. */
interface BodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

function streamOf(body: unknown): { getReader(): BodyReader; cancel(): Promise<void> } | null {
  return isRecord(body) && typeof body.getReader === "function"
    ? (body as unknown as { getReader(): BodyReader; cancel(): Promise<void> })
    : null;
}

/** Lets go of a body that will not be read, so its connection is freed. */
export function discardBody(body: unknown): void {
  try {
    streamOf(body)
      ?.cancel()
      .catch(() => {});
  } catch {}
}

/**
 * A response's body as text, at most `maxBytes` of it, counted after
 * decompression: a small compressed answer can hold gigabytes. A response with
 * no readable stream (a custom `fetch`) is checked once it was read.
 */
export async function readBody(
  response: { readonly body?: unknown; text(): Promise<string> },
  maxBytes: number,
): Promise<string> {
  const stream = streamOf(response.body);
  if (!stream) {
    const text = await response.text();
    // A UTF-16 unit is one to three bytes of UTF-8.
    const tooLarge =
      text.length > maxBytes ||
      (text.length * 3 > maxBytes && new TextEncoder().encode(text).byteLength > maxBytes);
    if (tooLarge) throw new BodyTooLargeError(maxBytes);
    return text;
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      reader.cancel().catch(() => {});
      throw new BodyTooLargeError(maxBytes);
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Why a request failed: the error's message and the code (`ECONNREFUSED`,
 * `ENOTFOUND`, a certificate's) or message of each error that caused it.
 * `fetch` says only "fetch failed" and keeps the reason in `cause`.
 */
export function requestErrorText(e: unknown): string {
  const text = errorText(e);
  const notes: string[] = [];
  let cause: unknown = e instanceof Error ? e.cause : undefined;
  // A chain can be a loop: a few links always name the reason.
  for (let depth = 0; depth < 5 && cause instanceof Error; depth++) {
    const code = "code" in cause && typeof cause.code === "string" ? cause.code : cause.message;
    if (code !== "" && !text.includes(code) && !notes.includes(code)) notes.push(code);
    cause = cause.cause;
  }
  return notes.length > 0 ? `${text} (${notes.join(": ")})` : text;
}

/** True for a URL `fetch` cannot parse: trying it again changes nothing. */
export function isInvalidUrlError(e: unknown): boolean {
  const cause = e instanceof Error ? e.cause : undefined;
  return cause instanceof Error && "code" in cause && cause.code === "ERR_INVALID_URL";
}

/** A note for a body that is no JSON because it is a web page, or an empty text. */
export function htmlHint(body: string): string {
  return /^\s*</.test(body) ? ": this looks like an HTML page, is the base URL right?" : "";
}

/**
 * A base URL that starts with a host (`feed.example.com`, `localhost:4000`)
 * and no scheme, as `https://...`; null for anything else (a URL, or a path a
 * browser resolves against its page).
 */
export function withMissingScheme(baseUrl: string): string | null {
  const base = baseUrl.trim();
  // "feed.json" alone is a file next to the page, not a host.
  if (base.includes("://") || /^[^/]+\.json$/i.test(base)) return null;
  return /^(localhost|[^\s/:]+(\.[^\s/:.]+)+|[^\s/:]+(?=:[0-9]))(:[0-9]+)?(\/|$)/.test(base)
    ? `https://${base}`
    : null;
}
