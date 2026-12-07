import { isRecord } from "../internal/util.js";
import { LedgerError, platformFetch } from "./ledger.js";

/**
 * An OAuth 2.0 client-credentials token source for the ledger fetchers'
 * `token` option. The token is cached until 30 seconds before it expires
 * (`expires_in`, default 300 seconds).
 */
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
    if (!isRecord(body) || typeof body.access_token !== "string") {
      throw new LedgerError("token endpoint returned no access_token");
    }
    const ttl = typeof body.expires_in === "number" ? body.expires_in : 300;
    cached = { token: body.access_token, expires: Date.now() + Math.max(0, ttl - 30) * 1000 };
    return cached.token;
  };
}
