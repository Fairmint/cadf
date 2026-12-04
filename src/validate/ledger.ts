/**
 * The optional on-ledger check of `cadf validate --ledger` (SPEC.md section
 * 12, step 5): is each declaration still active, and does it name the root,
 * methodology hash and signing key the feed serves?
 *
 * `DeclarationFetcher` is the pluggable part. Two implementations read the
 * Canton Ledger JSON API v2:
 *
 * - `jsonApiDeclarationFetcher` reads the contract as a party that sees it
 *   (the publisher or an observer): `/v2/events/events-by-contract-id`.
 * - `disclosureDeclarationFetcher` checks it as any party on a participant
 *   connected to the same synchronizer: it exercises the nonconsuming
 *   `CadfDeclaration_Check` choice (cadf-declaration 0.2.0 and later) with the
 *   served created-event blob as an explicitly disclosed contract. The
 *   publisher's participant confirms the exercise only while the declaration
 *   is active, so success proves it is active and returns its fields.
 *
 * URLs, credentials and parties come from configuration (the environment),
 * never from code.
 */

import type { ArchiveDeclaration } from "../core/types.js";
import { trimTrailingSlashes } from "./text-scan.js";

/** The `CadfDeclaration` create arguments, normalized. */
export interface LedgerDeclaration {
  publisher: string;
  observers: string[];
  feedId: string;
  asOf: string;
  specVersion: string;
  profiles: string[];
  methodologyHash: string;
  mode: "Root" | "Full";
  merkleRoot: string;
  items: string[];
  signingKeyId: string;
  supersedes: string | null;
}

export type DeclarationLookup =
  | {
      status: "active";
      /**
       * The contract's template id in package-id form, or null when the
       * ledger confirmed the contract without saying which package created it
       * (a disclosure check of a declaration the feed serves no `template_id`
       * for).
       */
      template_id: string | null;
      declaration: LedgerDeclaration;
      /** Notes on the check that do not fail it (a disclosure check that had to retry). */
      warnings?: string[];
    }
  | { status: "archived"; template_id: string }
  | { status: "not_found" }
  /**
   * The ledger refused a disclosure check of the contract: it is archived,
   * unknown on that synchronizer, or the served blob does not match its
   * contract id. A check by disclosure cannot tell these apart.
   */
  | { status: "rejected"; reason: string }
  /**
   * The declaration could not be checked this way, through no fault of the
   * declaration: a disclosure check the participants cannot run because one of
   * them (normally the publisher's) has not vetted a cadf-declaration version
   * with `CadfDeclaration_Check`. Only the publisher can change that; the
   * validator reports the declaration as not checked.
   */
  | { status: "uncheckable"; reason: string };

/** What the validator knows about a declaration when it looks it up. */
export interface DeclarationContext {
  /** The publisher party from discovery, the default party to read as. */
  publisher_party: string;
  /**
   * The declaration reference the archive serves for it. The validator always
   * passes it; the disclosure fetcher needs it (the blob to disclose).
   */
  declaration?: ArchiveDeclaration;
}

export interface DeclarationFetcher {
  /** Looks a declaration up by contract id. */
  fetchDeclaration(contractId: string, context: DeclarationContext): Promise<DeclarationLookup>;
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerError";
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function str(o: Obj, k: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new LedgerError(`declaration field ${k} is not text`);
  return v;
}
function strList(o: Obj, k: string): string[] {
  const v = o[k];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new LedgerError(`declaration field ${k} is not a list of text`);
  }
  return v as string[];
}

/** Normalizes a verbose JSON API v2 `createArgument` of `CadfDeclaration`. */
export function parseDeclarationArgument(arg: unknown): LedgerDeclaration {
  if (!isObj(arg)) throw new LedgerError("createArgument is not a record");
  const mode = arg.mode;
  const modeTag = isObj(mode) && typeof mode.tag === "string" ? mode.tag : mode;
  if (modeTag !== "Root" && modeTag !== "Full")
    throw new LedgerError("declaration mode is not Root or Full");
  let supersedes: unknown = arg.supersedes ?? null;
  // Optional encodings: null / value, or a nested `{ "Some": value }` form.
  if (isObj(supersedes) && "Some" in supersedes) supersedes = supersedes.Some;
  if (supersedes !== null && typeof supersedes !== "string") {
    throw new LedgerError("declaration supersedes is not a contract id");
  }
  return {
    publisher: str(arg, "publisher"),
    observers: strList(arg, "observers"),
    feedId: str(arg, "feedId"),
    asOf: str(arg, "asOf"),
    specVersion: str(arg, "specVersion"),
    profiles: strList(arg, "profiles"),
    methodologyHash: str(arg, "methodologyHash"),
    mode: modeTag,
    merkleRoot: str(arg, "merkleRoot"),
    items: strList(arg, "items"),
    signingKeyId: str(arg, "signingKeyId"),
    supersedes,
  };
}

/** Package-id form of the declaration's template id, as the archive may serve it. */
const PACKAGE_ID_TEMPLATE = /^[0-9a-f]{64}:Cadf\.Declaration:CadfDeclaration$/;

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

/** A `DeclarationFetcher` over the Ledger JSON API v2. */
export function jsonApiDeclarationFetcher(
  opts: JsonApiDeclarationFetcherOptions,
): DeclarationFetcher {
  const doFetch = opts.fetchImpl ?? fetch;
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
      if (res.status === 404) return { status: "not_found" };
      if (res.status !== 200) {
        // The body may describe the request; it never holds the token.
        if (/CONTRACT_EVENTS_NOT_FOUND|NOT_FOUND/.test(text)) return { status: "not_found" };
        throw new LedgerError(`ledger JSON API returned HTTP ${res.status}`);
      }
      // Ledger responses carry numbers (offsets), so the plain parser is right here.
      const body: unknown = JSON.parse(text);
      if (!isObj(body)) throw new LedgerError("ledger JSON API returned a non-object");
      const created =
        isObj(body.created) && isObj(body.created.createdEvent) ? body.created.createdEvent : null;
      const archived =
        isObj(body.archived) && isObj(body.archived.archivedEvent)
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

/** The template by package name: the participant picks its preferred vetted version of the package. */
export const CADF_DECLARATION_BY_NAME = "#cadf-declaration:Cadf.Declaration:CadfDeclaration";
/** The choice a party that is not a stakeholder exercises to check a declaration (0.2.0 and later). */
export const CADF_CHECK_CHOICE = "CadfDeclaration_Check";

/**
 * Canton error codes (3.4) with which a participant refuses a disclosure
 * check because of the contract or what the feed serves for it: archived
 * (`LOCAL_VERDICT_INACTIVE_CONTRACTS` from the publisher's participant,
 * `CONTRACT_NOT_ACTIVE`), unknown (`CONTRACT_NOT_FOUND`), a blob that does not
 * authenticate against the contract id or template id
 * (`DISCLOSED_CONTRACT_AUTHENTICATION_FAILED`, `CONTRACT_AUTHENTICATION_FAILED`,
 * `INVALID_DISCLOSED_CONTRACT`), or a served synchronizer id the contract is
 * not on (`DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH`). A package the
 * participants have not vetted (`PACKAGE_NOT_VETTED_BY_RECIPIENTS`) means the
 * declaration cannot be checked this way (UNVETTED). Any other refusal
 * (authentication, no shared synchronizer, a bad request) is a setup problem
 * of the checker and throws.
 */
const CONTRACT_REFUSAL =
  /\b(LOCAL_VERDICT_INACTIVE_CONTRACTS|CONTRACT_NOT_ACTIVE|CONTRACT_NOT_FOUND|DISCLOSED_CONTRACT_AUTHENTICATION_FAILED|CONTRACT_AUTHENTICATION_FAILED|INVALID_DISCLOSED_CONTRACT|DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH)\b/;
const UNVETTED = /\bPACKAGE_NOT_VETTED_BY_RECIPIENTS\b/;

export interface DisclosureDeclarationFetcherOptions {
  /** Ledger JSON API base URL of the checker's participant. */
  url: string;
  /** The party that submits each check (`actAs`). Any party hosted with submission rights. */
  checker: string;
  /** Returns a bearer token, or null for an unauthenticated (local) ledger. */
  token?: () => Promise<string | null>;
  /** The participant user to submit as, when the token does not name one (an unauthenticated ledger). */
  userId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Command ids; default a random UUID per check. */
  commandId?: () => string;
}

/** The error code of a Ledger JSON API error body (`{ "code": ... }`), or null. */
function errorCode(text: string): string | null {
  try {
    const body: unknown = JSON.parse(text);
    if (isObj(body) && typeof body.code === "string") return body.code;
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return null;
}

/**
 * A `DeclarationFetcher` that checks each declaration through explicit
 * disclosure: one `submit-and-wait-for-transaction` per declaration,
 * exercising `CadfDeclaration_Check` as `checker` with the served
 * `created_event_blob` (and `template_id` and `synchronizer_id` when served)
 * as a disclosed contract. The served `synchronizer_id` is the creation
 * synchronizer, so it is never sent as the command's synchronizer; when the
 * ledger refuses the check with it, the check is retried once without it, and
 * a pass then carries a warning.
 *
 * Each check is a ledger transaction: it costs the checker's participant
 * traffic, needs a cadf-declaration version with the choice (0.2.0 or later)
 * vetted by the checker's and the publisher's participants, and shows the
 * publisher's participant which party checked.
 */
export function disclosureDeclarationFetcher(
  opts: DisclosureDeclarationFetcherOptions,
): DeclarationFetcher {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = trimTrailingSlashes(opts.url);
  const newCommandId = opts.commandId ?? (() => `cadf-check-${globalThis.crypto.randomUUID()}`);
  type Outcome =
    | { kind: "ok"; result: unknown }
    | { kind: "refused"; code: string }
    | { kind: "unvetted" };

  const submit = async (
    contractId: string,
    blob: string,
    templateId: string | null,
    synchronizerId: string | null,
  ): Promise<Outcome> => {
    // The served synchronizer is where the declaration was created. It goes on the
    // disclosed contract only, never as the command's synchronizer, so routing can still
    // find the contract if it was reassigned; a stale one is retried without it.
    const disclosed = {
      contractId,
      createdEventBlob: blob,
      ...(templateId ? { templateId } : {}),
      ...(synchronizerId ? { synchronizerId } : {}),
    };
    const commands = {
      commands: [
        {
          ExerciseCommand: {
            templateId: CADF_DECLARATION_BY_NAME,
            contractId,
            choice: CADF_CHECK_CHOICE,
            choiceArgument: { checker: opts.checker },
          },
        },
      ],
      commandId: newCommandId(),
      actAs: [opts.checker],
      ...(opts.userId ? { userId: opts.userId } : {}),
      disclosedContracts: [disclosed],
    };
    // Ledger-effects shape: a nonconsuming exercise appears only there.
    const transactionFormat = {
      eventFormat: {
        filtersByParty: {
          [opts.checker]: {
            cumulative: [
              {
                identifierFilter: {
                  WildcardFilter: { value: { includeCreatedEventBlob: false } },
                },
              },
            ],
          },
        },
        verbose: true,
      },
      transactionShape: "TRANSACTION_SHAPE_LEDGER_EFFECTS",
    };
    const headers: Record<string, string> = { "content-type": "application/json" };
    const token = opts.token ? await opts.token() : null;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await doFetch(`${base}/v2/commands/submit-and-wait-for-transaction`, {
      method: "POST",
      headers,
      body: JSON.stringify({ commands, transactionFormat }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    const text = await res.text();
    if (res.status === 200) return { kind: "ok", result: JSON.parse(text) };
    // The body may describe the request; it never holds the token.
    const code = errorCode(text);
    const all = `${code ?? ""} ${text}`;
    if (UNVETTED.test(all)) return { kind: "unvetted" };
    const refusal = CONTRACT_REFUSAL.exec(all)?.[1];
    if (refusal) return { kind: "refused", code: refusal };
    throw new LedgerError(
      `ledger JSON API returned HTTP ${res.status}${code ? ` (${code})` : ""} for the disclosure check`,
    );
  };

  return {
    async fetchDeclaration(contractId, context) {
      const served = context.declaration;
      if (served === undefined) {
        throw new LedgerError(
          "the disclosure check needs the served declaration (DeclarationContext.declaration)",
        );
      }
      if (served.created_event_blob === null) {
        return {
          status: "rejected",
          reason:
            "the archive serves no created_event_blob for this declaration, so it cannot be disclosed",
        };
      }
      const servedTemplate =
        served.template_id !== undefined && PACKAGE_ID_TEMPLATE.test(served.template_id)
          ? served.template_id
          : null;
      const servedSynchronizer = served.synchronizer_id ?? null;
      const warnings: string[] = [];
      let outcome = await submit(
        contractId,
        served.created_event_blob,
        servedTemplate,
        servedSynchronizer,
      );
      if (outcome.kind === "refused" && servedSynchronizer !== null) {
        // The served synchronizer is the creation synchronizer: the declaration may have
        // been reassigned since. Retry once and let the participant route the check.
        const first = outcome.code;
        outcome = await submit(contractId, served.created_event_blob, servedTemplate, null);
        if (outcome.kind === "ok") {
          warnings.push(
            `the check was refused with the served synchronizer_id (${first}) and passed without it: the declaration is not on ${servedSynchronizer} now`,
          );
        }
      }
      if (outcome.kind === "unvetted") {
        return {
          status: "uncheckable",
          reason:
            "not checkable by disclosure: a participant of the check (normally the publisher's) has not vetted a cadf-declaration version with CadfDeclaration_Check (0.2.0 or later), which only the publisher can change (PACKAGE_NOT_VETTED_BY_RECIPIENTS)",
        };
      }
      if (outcome.kind === "refused") {
        return {
          status: "rejected",
          reason: `the ledger refused the check (${outcome.code}): the declaration is archived, unknown on the synchronizer, or what the archive serves for it does not match it`,
        };
      }
      const body = outcome.result;
      const tx = isObj(body) && isObj(body.transaction) ? body.transaction : null;
      const events = tx && Array.isArray(tx.events) ? tx.events : [];
      const exercised = events
        .map((e) => (isObj(e) && isObj(e.ExercisedEvent) ? e.ExercisedEvent : null))
        .filter(
          (e): e is Obj =>
            e !== null && e.contractId === contractId && e.choice === CADF_CHECK_CHOICE,
        );
      const first = exercised[0];
      if (exercised.length !== 1 || first === undefined) {
        throw new LedgerError(
          `the disclosure check's transaction holds ${exercised.length} ${CADF_CHECK_CHOICE} exercises of the contract, expected 1`,
        );
      }
      if (first.consuming === true) throw new LedgerError("the check exercise was consuming");
      return {
        status: "active",
        // Sent as the disclosed contract's template id, the ledger checked it against the blob.
        template_id: servedTemplate,
        declaration: parseDeclarationArgument(first.exerciseResult),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
  };
}

/** OAuth2 client-credentials token source with caching. */
export function clientCredentialsToken(args: {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  audience?: string;
  scope?: string;
  fetchImpl?: typeof fetch;
}): () => Promise<string> {
  const doFetch = args.fetchImpl ?? fetch;
  let cached: { token: string; expires: number } | null = null;
  return async () => {
    if (cached && cached.expires > Date.now()) return cached.token;
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: args.clientId,
      client_secret: args.clientSecret,
    });
    if (args.audience) form.set("audience", args.audience);
    if (args.scope) form.set("scope", args.scope);
    const res = await doFetch(args.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (res.status !== 200) throw new LedgerError(`token endpoint returned HTTP ${res.status}`);
    const body: unknown = await res.json();
    if (!isObj(body) || typeof body.access_token !== "string") {
      throw new LedgerError("token endpoint returned no access_token");
    }
    const ttl = typeof body.expires_in === "number" ? body.expires_in : 300;
    cached = { token: body.access_token, expires: Date.now() + Math.max(0, ttl - 30) * 1000 };
    return cached.token;
  };
}

/** Environment variables read by `declarationFetcherFromEnv` and `disclosureFetcherFromEnv`. */
export const LEDGER_ENV = {
  url: "CADF_LEDGER_JSON_API_URL",
  token: "CADF_LEDGER_TOKEN",
  tokenUrl: "CADF_LEDGER_OAUTH_TOKEN_URL",
  clientId: "CADF_LEDGER_OAUTH_CLIENT_ID",
  clientSecret: "CADF_LEDGER_OAUTH_CLIENT_SECRET",
  audience: "CADF_LEDGER_OAUTH_AUDIENCE",
  scope: "CADF_LEDGER_OAUTH_SCOPE",
  readAs: "CADF_LEDGER_READ_AS",
  actAs: "CADF_LEDGER_ACT_AS",
  userId: "CADF_LEDGER_USER_ID",
} as const;

/**
 * Builds the JSON API fetcher from the environment:
 * `CADF_LEDGER_JSON_API_URL` (required); a static `CADF_LEDGER_TOKEN`, or
 * `CADF_LEDGER_OAUTH_TOKEN_URL` + `_CLIENT_ID` + `_CLIENT_SECRET` (optional
 * `_AUDIENCE`, `_SCOPE`), or neither for an open local ledger;
 * `CADF_LEDGER_READ_AS`: comma-separated parties, or `*` for any party
 * (default: the publisher party from discovery).
 */
export function declarationFetcherFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DeclarationFetcher {
  const url = env[LEDGER_ENV.url];
  if (!url) throw new LedgerError(`--ledger needs ${LEDGER_ENV.url}`);
  const token = tokenFromEnv(env);
  const readAsRaw = env[LEDGER_ENV.readAs]?.trim();
  const readAs = !readAsRaw
    ? undefined
    : readAsRaw === "*"
      ? ("any" as const)
      : readAsRaw
          .split(",")
          .map((p) => p.trim())
          .filter((p) => p !== "");
  return jsonApiDeclarationFetcher({
    url,
    ...(token ? { token } : {}),
    ...(readAs ? { readAs } : {}),
  });
}

/**
 * Builds the disclosure fetcher from the environment: `CADF_LEDGER_JSON_API_URL`
 * and `CADF_LEDGER_ACT_AS` (the checker party, required), the token variables
 * as `declarationFetcherFromEnv`, and optionally `CADF_LEDGER_USER_ID` (the
 * participant user, for a ledger whose token names none).
 */
export function disclosureFetcherFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DeclarationFetcher {
  const url = env[LEDGER_ENV.url];
  if (!url) throw new LedgerError(`--ledger needs ${LEDGER_ENV.url}`);
  const checker = env[LEDGER_ENV.actAs]?.trim();
  if (!checker)
    throw new LedgerError(`--disclosure needs ${LEDGER_ENV.actAs} (the checking party)`);
  const token = tokenFromEnv(env);
  const userId = env[LEDGER_ENV.userId]?.trim();
  return disclosureDeclarationFetcher({
    url,
    checker,
    ...(token ? { token } : {}),
    ...(userId ? { userId } : {}),
  });
}

function tokenFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): (() => Promise<string | null>) | undefined {
  let token: (() => Promise<string | null>) | undefined;
  const staticToken = env[LEDGER_ENV.token];
  const tokenUrl = env[LEDGER_ENV.tokenUrl];
  if (staticToken) {
    token = async () => staticToken;
  } else if (tokenUrl) {
    const clientId = env[LEDGER_ENV.clientId];
    const clientSecret = env[LEDGER_ENV.clientSecret];
    if (!clientId || !clientSecret) {
      throw new LedgerError(
        `${LEDGER_ENV.tokenUrl} needs ${LEDGER_ENV.clientId} and ${LEDGER_ENV.clientSecret}`,
      );
    }
    const audience = env[LEDGER_ENV.audience];
    const scope = env[LEDGER_ENV.scope];
    token = clientCredentialsToken({
      tokenUrl,
      clientId,
      clientSecret,
      ...(audience ? { audience } : {}),
      ...(scope ? { scope } : {}),
    });
  }
  return token;
}
