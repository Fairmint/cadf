/**
 * The optional on-ledger check of `cadf validate --ledger` (SPEC.md section
 * 12, step 5): is each declaration still active, and does it name the root,
 * methodology hash and signing key the feed serves?
 *
 * `DeclarationFetcher` is the pluggable part. `jsonApiDeclarationFetcher`
 * reads the Canton Ledger JSON API v2 (`/v2/events/events-by-contract-id`).
 * Its URL, credentials and read-as parties come from configuration (the
 * environment), never from code.
 */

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
  | { status: "active"; template_id: string; declaration: LedgerDeclaration }
  | { status: "archived"; template_id: string }
  | { status: "not_found" };

export interface DeclarationFetcher {
  /**
   * Looks a declaration up by contract id. `context.publisher_party` is the
   * publisher party from discovery, the default party to read as.
   */
  fetchDeclaration(
    contractId: string,
    context: { publisher_party: string },
  ): Promise<DeclarationLookup>;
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

/** Environment variables read by `declarationFetcherFromEnv`. */
export const LEDGER_ENV = {
  url: "CADF_LEDGER_JSON_API_URL",
  token: "CADF_LEDGER_TOKEN",
  tokenUrl: "CADF_LEDGER_OAUTH_TOKEN_URL",
  clientId: "CADF_LEDGER_OAUTH_CLIENT_ID",
  clientSecret: "CADF_LEDGER_OAUTH_CLIENT_SECRET",
  audience: "CADF_LEDGER_OAUTH_AUDIENCE",
  scope: "CADF_LEDGER_OAUTH_SCOPE",
  readAs: "CADF_LEDGER_READ_AS",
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
