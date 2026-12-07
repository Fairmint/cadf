import { isRecord } from "../internal/util.js";
import {
  type DeclarationFetcher,
  LedgerError,
  parseDeclarationArgument,
  platformFetch,
} from "./ledger.js";
import { ledgerErrorCode } from "./ledger-errors.js";
import { trimTrailingSlashes } from "./text-scan.js";

export interface JsonApiDeclarationFetcherOptions {
  /** Ledger JSON API base URL, for example `https://participant.example/api/json-api`. */
  url: string;
  /** Returns a bearer token, or null for an unauthenticated (local) ledger. */
  token?: () => Promise<string | null>;
  /** Parties to read as; `any` reads as every hosted party (needs `CanReadAsAnyParty`). Default: the publisher. */
  readAs?: readonly string[] | "any";
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * A `DeclarationFetcher` that reads each declaration as a party that sees it
 * (the publisher or an observer) through the Ledger JSON API v2
 * (`/v2/events/events-by-contract-id`).
 */
export function jsonApiDeclarationFetcher(
  opts: JsonApiDeclarationFetcherOptions,
): DeclarationFetcher {
  const doFetch = opts.fetchImpl ?? platformFetch;
  const base = trimTrailingSlashes(opts.url);
  return {
    async fetchDeclaration(contractId, context) {
      const wildcard = {
        cumulative: [
          { identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } },
        ],
      };
      const readAs = opts.readAs ?? [context.publisher_party];
      const eventFormat =
        readAs === "any"
          ? { verbose: true, filtersByParty: {}, filtersForAnyParty: wildcard }
          : { verbose: true, filtersByParty: Object.fromEntries(readAs.map((p) => [p, wildcard])) };
      const headers: Record<string, string> = { "content-type": "application/json" };
      const token = opts.token ? await opts.token() : null;
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await doFetch(`${base}/v2/events/events-by-contract-id`, {
        method: "POST",
        headers,
        body: JSON.stringify({ contractId, eventFormat }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
      const text = await res.text();
      if (res.status !== 200) {
        // Only the ledger's own answer for this contract means "not found": a
        // bare 404 (a wrong URL) or another *_NOT_FOUND code (party, package)
        // is the checker's configuration, not the publisher's declaration.
        const code = ledgerErrorCode(text);
        if (code === "CONTRACT_EVENTS_NOT_FOUND") return { status: "not_found" };
        throw new LedgerError(
          `ledger JSON API returned HTTP ${res.status}${code ? ` (${code})` : ""}`,
        );
      }
      // Ledger responses carry numbers (offsets), so the plain parser is right here.
      const body: unknown = JSON.parse(text);
      if (!isRecord(body)) throw new LedgerError("ledger JSON API returned a non-object");
      const created =
        isRecord(body.created) && isRecord(body.created.createdEvent)
          ? body.created.createdEvent
          : null;
      const archived =
        isRecord(body.archived) && isRecord(body.archived.archivedEvent)
          ? body.archived.archivedEvent
          : null;
      const templateId =
        (created && typeof created.templateId === "string" && created.templateId) ||
        (archived && typeof archived.templateId === "string" && archived.templateId) ||
        "";
      if (archived) return { status: "archived", template_id: templateId };
      if (!created) return { status: "not_found" };
      return {
        status: "active",
        template_id: templateId,
        declaration: parseDeclarationArgument(created.createArgument),
      };
    },
  };
}
