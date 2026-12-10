import type { DeclarationLedgerApi } from "../canton/index.js";
import { isRecord } from "../internal/util.js";
import { LedgerError, platformFetch } from "../validate/ledger.js";
import { trimTrailingSlashes } from "../validate/text-scan.js";

export interface JsonApiLedgerOptions {
  /** Ledger JSON API v2 base URL, for example `https://participant.example/api/json-api`. */
  url: string;
  /** Returns a bearer token, or null for an unauthenticated (local) ledger. */
  token?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * `DeclarationLedgerApi` over the raw Ledger JSON API v2 endpoints, for a
 * publisher with no Canton SDK. A failed call throws a `LedgerError` that
 * carries the response body, which holds the Canton error code
 * (`DUPLICATE_COMMAND`, `CONTRACT_NOT_FOUND`, ...) the anchor reads to recover
 * a retried command.
 *
 * `getActiveContracts` uses the plain HTTP `/v2/state/active-contracts`, not the
 * streaming one: the participant refuses an answer longer than its
 * `http-list-max-elements-limit`, so anchoring fails loudly, never on a cut
 * list, once the party holds more active declarations than that. A feed with a
 * log keeps about one active, so the limit counts feeds, not days.
 */
export function jsonApiLedger(opts: JsonApiLedgerOptions): DeclarationLedgerApi {
  const doFetch = opts.fetchImpl ?? platformFetch;
  const base = trimTrailingSlashes(opts.url);
  const call = async (path: string, body?: unknown): Promise<unknown> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const token = opts.token ? await opts.token() : null;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await doFetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    const text = await res.text();
    if (res.status !== 200)
      throw new LedgerError(`ledger JSON API returned HTTP ${res.status} for ${path}: ${text}`);
    return JSON.parse(text);
  };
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
      if (typeof offset !== "number") throw new LedgerError("the ledger end has no offset");
      return call("/v2/state/active-contracts", {
        eventFormat: {
          verbose: true,
          filtersByParty: Object.fromEntries(parties.map((p) => [p, filter])),
        },
        activeAtOffset: offset,
      });
    },

    getUpdateByOffset: (params) => call("/v2/updates/update-by-offset", params),
  };
}
