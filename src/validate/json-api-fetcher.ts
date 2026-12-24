import { LIST_LIMIT_CODE, streamActiveContracts } from "../internal/active-contracts.js";
import { DECLARATION_TEMPLATE_BY_NAME } from "../internal/protocol.js";
import { errorText, isRecord } from "../internal/util.js";
import {
  type CreatedIn,
  type DeclarationFetcher,
  LedgerError,
  type ListedDeclaration,
  parseDeclarationArgument,
  platformFetch,
  requestSignal,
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
  /** Default: `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * Opens the stream that lists the active declarations when they are more than
   * the participant answers over HTTP. Default: `globalThis.WebSocket`.
   */
  webSocketImpl?: typeof WebSocket;
  /** Deadline of each request. Default 30 seconds. */
  timeoutMs?: number;
  /** Cancels every request, as `DeclarationContext.signal` does for one call. */
  signal?: AbortSignal;
}

type Filter = { cumulative: { identifierFilter: Record<string, unknown> }[] };

function eventFormatFor(readAs: readonly string[] | "any", filter: Filter) {
  return readAs === "any"
    ? { verbose: true, filtersByParty: {}, filtersForAnyParty: filter }
    : { verbose: true, filtersByParty: Object.fromEntries(readAs.map((p) => [p, filter])) };
}

const WILDCARD: Filter = {
  cumulative: [
    { identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } },
  ],
};

const DECLARATIONS: Filter = {
  cumulative: [
    {
      identifierFilter: {
        TemplateFilter: {
          value: { templateId: DECLARATION_TEMPLATE_BY_NAME, includeCreatedEventBlob: false },
        },
      },
    },
  ],
};

/** Who signed a contract, from its created event. */
function signatoriesOf(created: Record<string, unknown>): string[] {
  const { signatories } = created;
  if (!Array.isArray(signatories) || !signatories.every((p) => typeof p === "string"))
    throw new LedgerError("the created event does not name its signatories");
  return signatories;
}

/**
 * The active declarations of an `/v2/state/active-contracts` answer that
 * `publisher` signed for `feedId`. Anyone can create contracts that a reader
 * sees, so another signatory's are left out before anything of them is read.
 */
function listedDeclarations(body: unknown, publisher: string, feedId: string): ListedDeclaration[] {
  if (!Array.isArray(body)) throw new LedgerError("active-contracts did not return a list");
  const listed: ListedDeclaration[] = [];
  for (const entry of body) {
    const js =
      isRecord(entry) && isRecord(entry.contractEntry)
        ? entry.contractEntry.JsActiveContract
        : null;
    const created = isRecord(js) && isRecord(js.createdEvent) ? js.createdEvent : null;
    if (!created || typeof created.contractId !== "string") continue;
    if (!signatoriesOf(created).includes(publisher)) continue;
    const declaration = parseDeclarationArgument(created.createArgument);
    if (declaration.feedId !== feedId) continue;
    listed.push({
      contract_id: created.contractId,
      template_id: typeof created.templateId === "string" ? created.templateId : "",
      declaration,
    });
  }
  return listed;
}

/** `updateId` and `recordTime` of an `/v2/updates/update-by-offset` answer. */
function createdInOf(body: unknown): CreatedIn | null {
  const update = isRecord(body) && isRecord(body.update) ? body.update : null;
  const tx = update && isRecord(update.Transaction) ? update.Transaction.value : null;
  if (!isRecord(tx) || typeof tx.updateId !== "string" || typeof tx.recordTime !== "string")
    return null;
  return { update_id: tx.updateId, record_time: tx.recordTime };
}

/**
 * A `DeclarationFetcher` that reads each declaration as a party that sees it
 * (the publisher or an observer) through the Ledger JSON API v2
 * (`/v2/events/events-by-contract-id`, and `/v2/updates/update-by-offset`
 * for its create's update id and record time), and lists a feed's active
 * declarations for the fork check (`/v2/state/active-contracts` at the
 * ledger end, over a WebSocket when they are more than the participant's
 * limit for an HTTP answer). It reads an archived declaration's create until the
 * participant prunes it.
 */
export function jsonApiDeclarationFetcher(
  opts: JsonApiDeclarationFetcherOptions,
): DeclarationFetcher {
  const doFetch = opts.fetchImpl ?? platformFetch;
  const base = trimTrailingSlashes(opts.url);
  const request = async (
    path: string,
    signal: AbortSignal | undefined,
    body?: unknown,
  ): Promise<Response> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const token = opts.token ? await opts.token() : null;
    if (token) headers.authorization = `Bearer ${token}`;
    return doFetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: requestSignal(opts.timeoutMs ?? 30_000, opts.signal, signal),
    });
  };
  // Ledger responses carry numbers (offsets), so the plain parser is right here.
  const json = async (res: Response, what: string): Promise<unknown> => {
    const text = await res.text();
    if (res.status !== 200) {
      const code = ledgerErrorCode(text);
      throw new LedgerError(
        `ledger JSON API returned HTTP ${res.status}${code ? ` (${code})` : ""} for ${what}`,
      );
    }
    return JSON.parse(text);
  };
  const stream = async (
    body: unknown,
    signatory: string,
    signal: AbortSignal | undefined,
  ): Promise<unknown[]> => {
    const limit = requestSignal(opts.timeoutMs ?? 30_000, opts.signal, signal);
    try {
      return await streamActiveContracts({
        base,
        token: opts.token ? await opts.token() : null,
        request: body,
        signatory,
        signal: limit,
        webSocket: opts.webSocketImpl,
      });
    } catch (e) {
      limit.throwIfAborted();
      throw new LedgerError(errorText(e));
    }
  };
  /** The create's update, or a note saying why it could not be read (a pruned offset). */
  const createdIn = async (
    offset: unknown,
    readAs: readonly string[] | "any",
    signal: AbortSignal | undefined,
  ): Promise<{ created?: CreatedIn; warnings?: string[] }> => {
    const unread = (why: string) => ({
      warnings: [`its create's update id and record time were not compared: ${why}`],
    });
    if (typeof offset !== "number" && typeof offset !== "string")
      return unread("the create event has no offset");
    const res = await request("/v2/updates/update-by-offset", signal, {
      offset: Number(offset),
      updateFormat: {
        includeTransactions: {
          eventFormat: eventFormatFor(readAs, WILDCARD),
          transactionShape: "TRANSACTION_SHAPE_ACS_DELTA",
        },
      },
    });
    const text = await res.text();
    if (res.status !== 200) {
      const code = ledgerErrorCode(text);
      return unread(`the update read returned HTTP ${res.status}${code ? ` (${code})` : ""}`);
    }
    const created = createdInOf(JSON.parse(text));
    return created ? { created } : unread("the update read returned no transaction");
  };
  return {
    readsArchived: true,
    async listActiveDeclarations(context) {
      const end = await json(
        await request("/v2/state/ledger-end", context.signal),
        "the ledger end",
      );
      const offset = isRecord(end) ? end.offset : undefined;
      if (typeof offset !== "number" && typeof offset !== "string")
        throw new LedgerError("the ledger end has no offset");
      const readAs = opts.readAs ?? [context.publisher_party];
      const body = { eventFormat: eventFormatFor(readAs, DECLARATIONS), activeAtOffset: offset };
      const res = await request("/v2/state/active-contracts", context.signal, body);
      const listed =
        res.status === 413 && ledgerErrorCode(await res.clone().text()) === LIST_LIMIT_CODE
          ? await stream(body, context.publisher_party, context.signal)
          : await json(res, "the active declarations");
      return listedDeclarations(listed, context.publisher_party, context.feed_id);
    },

    async fetchDeclaration(contractId, context) {
      const readAs = opts.readAs ?? [context.publisher_party];
      const res = await request("/v2/events/events-by-contract-id", context.signal, {
        contractId,
        eventFormat: eventFormatFor(readAs, WILDCARD),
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
      if (!created)
        return archived ? { status: "archived", template_id: templateId } : { status: "not_found" };
      const declaration = parseDeclarationArgument(created.createArgument);
      const update = await createdIn(created.offset, readAs, context.signal);
      return {
        status: archived ? "archived" : "active",
        template_id: templateId,
        signatories: signatoriesOf(created),
        declaration,
        ...update,
      };
    },
  };
}
