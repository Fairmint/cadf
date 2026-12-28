/**
 * The ledger configuration of the commands' `--ledger` and of `cadf serve`: builds
 * a ledger fetcher, or a token source, from the CADF_LEDGER_* environment
 * variables. A library caller passes options to `jsonApiDeclarationFetcher` or
 * `disclosureDeclarationFetcher` instead.
 */
import { disclosureDeclarationFetcher } from "./validate/disclosure-fetcher.js";
import { jsonApiDeclarationFetcher } from "./validate/json-api-fetcher.js";
import { type DeclarationFetcher, LedgerError } from "./validate/ledger.js";
import { clientCredentialsToken } from "./validate/oauth.js";

export type Env = Readonly<Record<string, string | undefined>>;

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

/** Bearer token of a restricted feed, for the commands that read one. */
export const FEED_TOKEN_ENV = "CADF_FEED_TOKEN";

/** What `FEED_TOKEN_ENV` does, for a command's `--help`. */
export const FEED_TOKEN_HELP = `A restricted feed is read with the bearer token in ${FEED_TOKEN_ENV}, sent to <base-url>'s host alone.`;

/** The variables `--ledger` reads, one per line, for a command's `--help`. */
export const LEDGER_ENV_HELP = `  ${LEDGER_ENV.url}         Ledger JSON API v2 base URL (required)
  ${LEDGER_ENV.token}                a bearer token; or, instead, OAuth 2.0 client credentials:
  ${LEDGER_ENV.tokenUrl}      the token endpoint
  ${LEDGER_ENV.clientId}      the client id (required with the token endpoint)
  ${LEDGER_ENV.clientSecret}  the client secret (required with the token endpoint)
  ${LEDGER_ENV.audience}       optional token request parameter
  ${LEDGER_ENV.scope}          optional token request parameter
  ${LEDGER_ENV.readAs}              parties to read as, comma-separated, or * for any
                                   (default: the publisher party from discovery)
  ${LEDGER_ENV.actAs}               with --disclosure (required): the checking party
  ${LEDGER_ENV.userId}              the participant user to submit as, when no token names one:
                                   with --disclosure, and for cadf serve`;

/**
 * Builds the JSON API fetcher from the environment:
 * `CADF_LEDGER_JSON_API_URL` (required); a static `CADF_LEDGER_TOKEN`, or
 * `CADF_LEDGER_OAUTH_TOKEN_URL` + `_CLIENT_ID` + `_CLIENT_SECRET` (optional
 * `_AUDIENCE`, `_SCOPE`), or neither for an open local ledger;
 * `CADF_LEDGER_READ_AS`: comma-separated parties, or `*` for any party
 * (default: the publisher party from discovery).
 */
export function declarationFetcherFromEnv(env: Env): DeclarationFetcher {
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
export function disclosureFetcherFromEnv(env: Env): DeclarationFetcher {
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

export function tokenFromEnv(env: Env): (() => Promise<string | null>) | undefined {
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

/** The variables of a publisher that holds its party's key itself, for `cadf serve` and `cadf party`. */
export const PARTY_KEY_ENV = {
  seed: "CADF_LEDGER_PARTY_SEED",
  synchronizerId: "CADF_LEDGER_SYNCHRONIZER_ID",
} as const;

/** A seed as the variables hold one: 32 bytes in hex. */
export const HEX_SEED = /^[0-9a-f]{64}$/i;

/**
 * The key of the publisher party, when the publisher holds it itself (`externalPartyLedger`), with the
 * synchronizer its declarations live on; null when the participant acts for the party. Throws `LedgerError`
 * for a key that is none, or without its synchronizer. No message quotes the seed.
 */
export function partyKeyFromEnv(env: Env): { seed: Uint8Array; synchronizerId: string } | null {
  const seed = env[PARTY_KEY_ENV.seed]?.trim();
  if (!seed) return null;
  if (!HEX_SEED.test(seed))
    throw new LedgerError(`${PARTY_KEY_ENV.seed} must be 64 hex characters (a 32-byte seed)`);
  const synchronizerId = env[PARTY_KEY_ENV.synchronizerId]?.trim();
  if (!synchronizerId)
    throw new LedgerError(`${PARTY_KEY_ENV.seed} needs ${PARTY_KEY_ENV.synchronizerId}`);
  return { seed: Uint8Array.from(Buffer.from(seed, "hex")), synchronizerId };
}
