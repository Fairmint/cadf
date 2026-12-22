/**
 * `DeclarationLedgerApi` over the raw Ledger JSON API v2 endpoints, for a
 * publisher with no Canton SDK. It is what `cadf serve` anchors through.
 */
import { isRecord } from "../internal/util.js";
import type { DeclarationLedgerApi } from "./ledger.js";

export interface JsonApiLedgerOptions {
  /** Ledger JSON API v2 base URL, for example `https://participant.example/api/json-api`. */
  url: string;
  /** Returns a bearer token, or null for an unauthenticated (local) ledger. Asked for every request. */
  token?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  /** For each request. Default 60,000. */
  timeoutMs?: number;
}

/**
 * The participant refused a request or answered something that is not its
 * API. The message holds the answer's body, which names the Canton error
 * (`DUPLICATE_COMMAND`, `CONTRACT_NOT_FOUND`, ...): the anchor reads it to
 * recover a command it already submitted.
 */
export class JsonApiLedgerError extends Error {
  constructor(
    message: string,
    /** The HTTP status, or null when the answer came but could not be read. */
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "JsonApiLedgerError";
  }
}

function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (url[end - 1] === "/") end--;
  return url.slice(0, end);
}

/**
 * A `DeclarationLedgerApi` for `CantonDeclarationLedger`. A failed request
 * throws `JsonApiLedgerError`; nothing is retried here, because a command
 * that failed may have been committed and the anchor finds that out itself.
 *
 * `getActiveContracts` uses the plain HTTP `/v2/state/active-contracts`, not the
 * streaming one: the participant refuses an answer longer than its
 * `http-list-max-elements-limit` (200 by default), so anchoring fails loudly,
 * never on a cut list, once the party holds more active declarations than
 * that. A feed with a log keeps about one active, so the limit counts feeds,
 * not days.
 *
 * `now` is the `Date` header of the participant's (or its proxy's) answer, in
 * whole seconds, or null without one: the publisher compares its own clock
 * with it before it decides a day.
 */
export function jsonApiLedger(options: JsonApiLedgerOptions): DeclarationLedgerApi {
  // Looked up at each call: a host may replace the global `fetch` (a proxy, a test) after this.
  const doFetch = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const base = withoutTrailingSlashes(options.url);

  const request = async (path: string, body?: unknown): Promise<{ json: unknown; at: Headers }> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const token = options.token ? await options.token() : null;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await doFetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    });
    const text = await res.text();
    if (res.status !== 200)
      throw new JsonApiLedgerError(
        `ledger JSON API returned HTTP ${res.status} for ${path}: ${text}`,
        res.status,
      );
    try {
      return { json: JSON.parse(text), at: res.headers };
    } catch {
      throw new JsonApiLedgerError(`ledger JSON API answered ${path} with no JSON`, res.status);
    }
  };
  const call = async (path: string, body?: unknown): Promise<unknown> =>
    (await request(path, body)).json;

  return {
    submitAndWaitForTransaction: ({ transactionFormat, ...commands }) =>
      call("/v2/commands/submit-and-wait-for-transaction", { commands, transactionFormat }),

    async getActiveContracts({ parties, templateIds, includeCreatedEventBlob }) {
      const filter = {
        cumulative: templateIds.map((templateId) => ({
          identifierFilter: { TemplateFilter: { value: { templateId, includeCreatedEventBlob } } },
        })),
      };
      const end = await call("/v2/state/ledger-end");
      const offset = isRecord(end) ? end.offset : undefined;
      if (typeof offset !== "number") throw new JsonApiLedgerError("the ledger end has no offset");
      return call("/v2/state/active-contracts", {
        eventFormat: {
          verbose: true,
          filtersByParty: Object.fromEntries(parties.map((p) => [p, filter])),
        },
        activeAtOffset: offset,
      });
    },

    getUpdateByOffset: (params) => call("/v2/updates/update-by-offset", params),

    async now() {
      const date = Date.parse((await request("/v2/state/ledger-end")).at.get("date") ?? "");
      return Number.isNaN(date) ? null : new Date(date);
    },
  };
}
