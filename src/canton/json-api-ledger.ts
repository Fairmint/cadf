/**
 * `DeclarationLedgerApi` over the raw Ledger JSON API v2 endpoints, for a
 * publisher with no Canton SDK. It is what `cadf serve` anchors through.
 */
import { LIST_LIMIT_CODE, streamActiveContracts } from "../internal/active-contracts.js";
import { isRecord } from "../internal/util.js";
import type { CadfErrorCode } from "../publisher/errors.js";
import type { DeclarationLedgerApi } from "./ledger.js";

export interface JsonApiLedgerOptions {
  /** Ledger JSON API v2 base URL, for example `https://participant.example/api/json-api`. */
  url: string;
  /** Returns a bearer token, or null for an unauthenticated (local) ledger. Asked for every request. */
  token?: () => Promise<string | null>;
  /**
   * The participant user each command is submitted as, when no token names one: an open ledger
   * (a local sandbox) refuses a command without it. With a token, leave it out or give its user.
   */
  userId?: string;
  fetchImpl?: typeof fetch;
  /**
   * Opens the stream that lists the active declarations when they are more than
   * the participant answers over HTTP. Default: `globalThis.WebSocket`.
   */
  webSocketImpl?: typeof WebSocket;
  /** For each request. Default 60,000. */
  timeoutMs?: number;
}

/**
 * The participant could not be reached, refused a request, or answered
 * something that is not its API. The message of a refusal holds the answer's
 * body, which names the Canton error (`DUPLICATE_COMMAND`,
 * `CONTRACT_NOT_FOUND`, ...): the anchor reads it to recover a command it
 * already submitted. An unreachable one has the failure of `fetch` as `cause`.
 */
export class JsonApiLedgerError extends Error {
  /** `ledger_unavailable`, or `ledger_answer_invalid` for an answer that cannot be read. */
  readonly code: CadfErrorCode;
  /** The HTTP status of a refusal or of an answer that is no JSON, else null. */
  readonly status: number | null;

  constructor(message: string, options: { code: CadfErrorCode; status?: number; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "JsonApiLedgerError";
    this.code = options.code;
    this.status = options.status ?? null;
  }
}

/**
 * Runs a part of a request that fails with an error of `fetch` or of the
 * host's token, which has no code: an outage must read the same in a log
 * however it shows.
 */
async function reaching<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw new JsonApiLedgerError(
      `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { code: "ledger_unavailable", cause },
    );
  }
}

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/** The requests of `jsonApiLedger`, for what else talks to the same API (`external-ledger.ts`). */
export function jsonApiRequests(options: JsonApiLedgerOptions) {
  // Looked up at each call: a host may replace the global `fetch` (a proxy, a test) after this.
  const doFetch = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const base = withoutTrailingSlashes(options.url);

  const tokenNow = () =>
    reaching("no token for the ledger JSON API", async () => (await options.token?.()) ?? null);

  const request = async (path: string, body?: unknown): Promise<{ json: unknown; at: Headers }> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const token = await tokenNow();
    if (token) headers.authorization = `Bearer ${token}`;
    const { res, text } = await reaching(
      `ledger JSON API could not be reached for ${path}`,
      async () => {
        const answer = await doFetch(`${base}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
        });
        return { res: answer, text: await answer.text() };
      },
    );
    if (res.status !== 200)
      throw new JsonApiLedgerError(
        `ledger JSON API returned HTTP ${res.status} for ${path}: ${text}`,
        { code: "ledger_unavailable", status: res.status },
      );
    try {
      return { json: JSON.parse(text), at: res.headers };
    } catch {
      throw new JsonApiLedgerError(`ledger JSON API answered ${path} with no JSON`, {
        code: "ledger_answer_invalid",
        status: res.status,
      });
    }
  };
  const call = async (path: string, body?: unknown): Promise<unknown> =>
    (await request(path, body)).json;

  return { base, tokenNow, request, call };
}

/**
 * A `DeclarationLedgerApi` for `CantonDeclarationLedger`. A failed request
 * throws `JsonApiLedgerError`, which has a code; nothing is retried here,
 * because a command that failed may have been committed and the anchor finds
 * that out itself.
 *
 * `getActiveContracts` asks `/v2/state/active-contracts` over plain HTTP, which
 * the participant refuses once the answer is longer than its
 * `http-list-max-elements-limit` (200 by default), and then reads the same list
 * over a WebSocket, which has no limit. Never a cut list: a stream that breaks
 * off is an error. The limit counts every active declaration the party sees,
 * those that other parties created included.
 *
 * `now` is the `Date` header of the participant's (or its proxy's) answer, in
 * whole seconds, or null without one: the publisher compares its own clock
 * with it before it decides a snapshot.
 */
export function jsonApiLedger(options: JsonApiLedgerOptions): DeclarationLedgerApi {
  const { base, tokenNow, request, call } = jsonApiRequests(options);

  return {
    submitAndWaitForTransaction: ({ transactionFormat, ...commands }) =>
      call("/v2/commands/submit-and-wait-for-transaction", {
        commands: options.userId ? { ...commands, userId: options.userId } : commands,
        transactionFormat,
      }),

    async getActiveContracts({ parties, templateIds, includeCreatedEventBlob, signatory }) {
      const filter = {
        cumulative: templateIds.map((templateId) => ({
          identifierFilter: { TemplateFilter: { value: { templateId, includeCreatedEventBlob } } },
        })),
      };
      const end = await call("/v2/state/ledger-end");
      const offset = isRecord(end) ? end.offset : undefined;
      if (typeof offset !== "number")
        throw new JsonApiLedgerError("the ledger end has no offset", {
          code: "ledger_answer_invalid",
        });
      const path = "/v2/state/active-contracts";
      const body = {
        eventFormat: {
          verbose: true,
          filtersByParty: Object.fromEntries(parties.map((p) => [p, filter])),
        },
        activeAtOffset: offset,
      };
      try {
        return await call(path, body);
      } catch (error) {
        const tooMany =
          error instanceof JsonApiLedgerError &&
          error.status === 413 &&
          error.message.includes(LIST_LIMIT_CODE);
        if (!tooMany) throw error;
      }
      const token = await tokenNow();
      return reaching(`ledger JSON API gave no list over a WebSocket for ${path}`, () =>
        streamActiveContracts({
          base,
          token,
          request: body,
          signatory,
          signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
          webSocket: options.webSocketImpl,
        }),
      );
    },

    getUpdateByOffset: (params) => call("/v2/updates/update-by-offset", params),

    async now() {
      const asOf = Date.parse((await request("/v2/state/ledger-end")).at.get("date") ?? "");
      return Number.isNaN(asOf) ? null : new Date(asOf);
    },
  };
}
