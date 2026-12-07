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
 *   `CadfDeclaration_Check` choice of a released cadf-declaration package
 *   (0.2.0), pinned by package id, with the served created-event blob as an
 *   explicitly disclosed contract. The publisher's participant confirms the
 *   exercise only while the declaration is active, so success proves it is
 *   active and returns its fields.
 *
 * URLs, credentials and parties come from configuration (the environment),
 * never from code.
 */

import type { ArchiveDeclaration } from "../core/types.js";
import { trimTrailingSlashes } from "./text-scan.js";

/**
 * The platform's `fetch`, looked up and called as a method of `globalThis` on
 * every request. A detached copy (`const f = fetch; f(url)`) throws "Illegal
 * invocation" in browsers and some runtimes, and a copy taken once would miss a
 * `fetch` installed or replaced later.
 */
const platformFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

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
   * them (normally the publisher's) has not vetted the released package the
   * check names (`CADF_CHECK_PACKAGES`). Only the publisher can change that; the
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

/** The declaration template by package name, as a disclosure check names it (with a package preference). */
export const CADF_DECLARATION_BY_NAME = "#cadf-declaration:Cadf.Declaration:CadfDeclaration";
/** The choice a party that is not a stakeholder exercises to check a declaration (0.2.0 and later). */
export const CADF_CHECK_CHOICE = "CadfDeclaration_Check";

/**
 * Released cadf-declaration versions whose `CadfDeclaration_Check` this
 * library knows returns the declaration unchanged (`pure this`, SPEC.md
 * section 15), oldest first. A disclosure check exercises the choice through
 * one of these packages, pinned by package id: by package name alone, the
 * participants would run whichever vetted package called `cadf-declaration`
 * they prefer, and a later or custom upgrade's check could return other
 * fields. The exercise names the template by package name and pins the
 * package with `packageIdSelectionPreference` (a package-id template id in a
 * command is deprecated in Canton 3.x), and the exercised event must report
 * the pinned package. Under smart contract upgrades a declaration created
 * under any upgrade-compatible version (0.1.0 included) is exercised through
 * the pinned package. Add a release here when it is published.
 */
export const CADF_CHECK_PACKAGES: ReadonlyArray<{ version: string; package_id: string }> = [
  {
    version: "0.2.0",
    package_id: "f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85",
  },
];

const DECLARATION_TEMPLATE = "Cadf.Declaration:CadfDeclaration";

/** The template id a check exercises through: `<package id>:Cadf.Declaration:CadfDeclaration`. */
export function cadfCheckTemplateId(packageId: string): string {
  return `${packageId}:${DECLARATION_TEMPLATE}`;
}

/** The package a check runs by default: the newest entry of `CADF_CHECK_PACKAGES`. */
export const CADF_CHECK_PACKAGE_ID: string = (() => {
  const newest = CADF_CHECK_PACKAGES[CADF_CHECK_PACKAGES.length - 1];
  if (newest === undefined) throw new LedgerError("no released check-capable package");
  return newest.package_id;
})();

/**
 * Canton error codes (3.4) with which a participant refuses a disclosure
 * check because of the contract or what the feed serves for it: archived
 * (`LOCAL_VERDICT_INACTIVE_CONTRACTS` from the publisher's participant,
 * `CONTRACT_NOT_ACTIVE`), unknown (`CONTRACT_NOT_FOUND`), a blob that does not
 * authenticate against the contract id or template id
 * (`DISCLOSED_CONTRACT_AUTHENTICATION_FAILED`, `CONTRACT_AUTHENTICATION_FAILED`,
 * `INVALID_DISCLOSED_CONTRACT`), or a served synchronizer id the contract is
 * not on (`DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH`). A package the
 * participants have not vetted means the declaration cannot be checked this
 * way (`isUnvetted`). Any other refusal (authentication, no shared
 * synchronizer, a bad request) is a setup problem of the checker and throws.
 *
 * These are matched against the error's code (`ledgerErrorCode`), never
 * against its message or context, which can echo request data.
 */
const CONTRACT_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "LOCAL_VERDICT_INACTIVE_CONTRACTS",
  "CONTRACT_NOT_ACTIVE",
  "CONTRACT_NOT_FOUND",
  "DISCLOSED_CONTRACT_AUTHENTICATION_FAILED",
  "CONTRACT_AUTHENTICATION_FAILED",
  "INVALID_DISCLOSED_CONTRACT",
  "DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH",
]);
/** Raised after submission, normally only when vetting changes while the check is in flight. */
const UNVETTED_CODE = "PACKAGE_NOT_VETTED_BY_RECIPIENTS";
/**
 * How Canton 3.x routing normally refuses a package an informee has not
 * vetted: it checks vetting before submission and answers with a routing code,
 * not `PACKAGE_NOT_VETTED_BY_RECIPIENTS`. The prescribed synchronizer (the
 * disclosed contract's) gives `INVALID_PRESCRIBED_SYNCHRONIZER_ID`, none gives
 * `NO_SYNCHRONIZER_FOR_SUBMISSION`. The codes cover other routing failures
 * too, so only a `cause` that starts with Canton's message for the code and
 * gives the unknown-package reason counts. This is text-based: the reason
 * sentence has spaces, so no identifier the request sends (party, synchronizer
 * or contract id) can echo it.
 */
const UNVETTED_ROUTING: ReadonlyMap<string, RegExp> = new Map([
  [
    "INVALID_PRESCRIBED_SYNCHRONIZER_ID",
    /^Cannot submit transaction to prescribed synchronizer \S+ because: Some packages are not known to all informees\b/,
  ],
  [
    "NO_SYNCHRONIZER_FOR_SUBMISSION",
    /^No valid synchronizer for submission found\..*\bSome packages are not known to all informees\b/s,
  ],
]);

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
  /**
   * The package id to exercise the check through; one of `CADF_CHECK_PACKAGES`
   * (default: the newest, `CADF_CHECK_PACKAGE_ID`).
   */
  checkPackageId?: string;
}

/** A Canton error code on its own, as the JSON API's `code` member holds it. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;
/**
 * A Canton error id at the start of a text: `CODE(<category>,<correlation id>)`,
 * as a Canton error's description begins. Only the start counts: a code
 * elsewhere in a text may be echoed request data.
 */
const ERROR_ID_PREFIX = /^([A-Z][A-Z0-9_]*[A-Z0-9])\(\d+,[0-9A-Za-z-]*\)/;

/** The `cause` of a Ledger JSON API error body, without a leading Canton error id, or null. */
function ledgerErrorCause(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(body) || typeof body.cause !== "string") return null;
  const cause = body.cause.trimStart();
  const id = ERROR_ID_PREFIX.exec(cause);
  return id ? cause.slice(id[0].length).replace(/^:\s*/, "") : cause;
}

/**
 * Whether a refusal means a participant of the check has not vetted the check
 * package: `PACKAGE_NOT_VETTED_BY_RECIPIENTS`, or a routing refusal whose
 * cause gives the unknown-package reason (`UNVETTED_ROUTING`).
 */
function isUnvetted(code: string | null, text: string): boolean {
  if (code === UNVETTED_CODE) return true;
  const pattern = code === null ? undefined : UNVETTED_ROUTING.get(code);
  if (pattern === undefined) return false;
  const cause = ledgerErrorCause(text);
  return cause !== null && pattern.test(cause);
}

/**
 * The error code of a Ledger JSON API error response, or null. The structured
 * `code` member decides when it is present. Without it, only a Canton error id
 * at the very start of `cause` (or of a body that is not JSON) is read; the
 * rest of the body (message, context, resources) is never searched, since it
 * can echo request data such as a synchronizer id.
 */
export function ledgerErrorCode(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return ERROR_ID_PREFIX.exec(text.trimStart())?.[1] ?? null;
  }
  if (!isObj(body)) return null;
  if (typeof body.code === "string") {
    const code = body.code.trim();
    if (ERROR_CODE.test(code)) return code;
    const prefixed = ERROR_ID_PREFIX.exec(code)?.[1];
    if (prefixed !== undefined) return prefixed;
  }
  if (typeof body.cause === "string")
    return ERROR_ID_PREFIX.exec(body.cause.trimStart())?.[1] ?? null;
  return null;
}

/**
 * A `DeclarationFetcher` that checks each declaration through explicit
 * disclosure: one `submit-and-wait-for-transaction` per declaration,
 * exercising `CadfDeclaration_Check` of a released package pinned by package
 * id (`checkPackageId`, default `CADF_CHECK_PACKAGE_ID`; sent as the
 * command's `packageIdSelectionPreference` with the template by package name)
 * as `checker` with the served
 * `created_event_blob` (and `template_id` and `synchronizer_id` when served)
 * as a disclosed contract. The served `synchronizer_id` is the creation
 * synchronizer, so it is never sent as the command's synchronizer; when the
 * ledger refuses the check with it, the check is retried once without it, and
 * a pass then carries a warning.
 *
 * Each check is a ledger transaction: it costs the checker's participant
 * traffic, needs that package vetted by the checker's and the publisher's
 * participants, and shows the
 * publisher's participant which party checked.
 */
export function disclosureDeclarationFetcher(
  opts: DisclosureDeclarationFetcherOptions,
): DeclarationFetcher {
  const doFetch = opts.fetchImpl ?? platformFetch;
  const base = trimTrailingSlashes(opts.url);
  const newCommandId = opts.commandId ?? (() => `cadf-check-${globalThis.crypto.randomUUID()}`);
  const checkPackageId = opts.checkPackageId ?? CADF_CHECK_PACKAGE_ID;
  const checkVersion = CADF_CHECK_PACKAGES.find((p) => p.package_id === checkPackageId)?.version;
  if (checkVersion === undefined) {
    throw new LedgerError(
      `${checkPackageId} is not a released cadf-declaration package with ${CADF_CHECK_CHOICE}`,
    );
  }
  // Pinned by package id: the check's result comes from released code, whatever the
  // participants vet under the package name or whichever package created the declaration.
  // The command names the template by package name and prefers the pinned package (the
  // package-id form in commands is deprecated); the exercised event must report it.
  const checkTemplateId = cadfCheckTemplateId(checkPackageId);
  type Outcome =
    | { kind: "ok"; result: unknown }
    | { kind: "refused"; code: string }
    | { kind: "unvetted"; code: string };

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
      packageIdSelectionPreference: [checkPackageId],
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
    // The body may describe the request; it never holds the token. Only its code classifies it.
    const code = ledgerErrorCode(text);
    if (isUnvetted(code, text)) return { kind: "unvetted", code: code ?? UNVETTED_CODE };
    if (code !== null && CONTRACT_REFUSAL_CODES.has(code)) return { kind: "refused", code };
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
          reason: `not checkable by disclosure: a participant of the check (normally the publisher's) has not vetted cadf-declaration ${checkVersion} (${checkPackageId}), the package the check runs, which only the publisher can change (${outcome.code})`,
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
      // The exercised event names the template whose choice ran: it must be the pinned package,
      // which also catches a participant that ignored the package preference.
      if (first.templateId !== checkTemplateId) {
        throw new LedgerError(
          `the check ran under template ${typeof first.templateId === "string" ? first.templateId : "(none reported)"}, not the pinned ${checkTemplateId}`,
        );
      }
      return {
        status: "active",
        // The creation package, not the check's: sent as the disclosed contract's template id,
        // the ledger checked it against the blob.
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
  const doFetch = args.fetchImpl ?? platformFetch;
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
