import { afterEach, describe, expect, it, vi } from "vitest";
import { declarationFetcherFromEnv } from "../src/cli-env.js";
import { clientCredentialsToken, LedgerError } from "../src/validate/index.js";

const TOKEN_URL = "https://auth.example/oauth/token";

/** A token endpoint stub that records each request and answers with `reply`. */
function tokenEndpoint(reply: () => Response) {
  const requests: URLSearchParams[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    requests.push(new URLSearchParams(String(init?.body)));
    return reply();
  }) as typeof fetch;
  return { requests, fetchImpl };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.useRealTimers();
});

describe("clientCredentialsToken", () => {
  it("fails a token request that gets no answer within timeoutMs, or when signal aborts", async () => {
    // A token endpoint that never answers, until its request is aborted.
    const fetchImpl = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const args = { tokenUrl: TOKEN_URL, clientId: "validator", clientSecret: "s3cret", fetchImpl };
    await expect(clientCredentialsToken({ ...args, timeoutMs: 20 })()).rejects.toThrow(
      /token endpoint request failed/,
    );
    const controller = new AbortController();
    const pending = clientCredentialsToken({ ...args, signal: controller.signal })();
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow(/token endpoint request failed: cancelled/);
  });

  it("posts the client credentials and reuses the token until 30 seconds before it expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const endpoint = tokenEndpoint(() => json({ access_token: "t1", expires_in: 120 }));
    const token = clientCredentialsToken({
      tokenUrl: TOKEN_URL,
      clientId: "validator",
      clientSecret: "s3cret",
      audience: "https://ledger.example",
      scope: "daml_ledger_api",
      fetchImpl: endpoint.fetchImpl,
    });
    expect(await token()).toBe("t1");
    expect(Object.fromEntries(endpoint.requests[0] ?? [])).toEqual({
      grant_type: "client_credentials",
      client_id: "validator",
      client_secret: "s3cret",
      audience: "https://ledger.example",
      scope: "daml_ledger_api",
    });
    vi.advanceTimersByTime(89_000);
    expect(await token()).toBe("t1");
    expect(endpoint.requests).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    await token();
    expect(endpoint.requests).toHaveLength(2);
  });

  it("caches a token without expires_in for 300 seconds less the margin", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    const endpoint = tokenEndpoint(() => json({ access_token: "t" }));
    const token = clientCredentialsToken({
      tokenUrl: TOKEN_URL,
      clientId: "c",
      clientSecret: "s",
      fetchImpl: endpoint.fetchImpl,
    });
    await token();
    expect(endpoint.requests[0]?.has("audience")).toBe(false);
    vi.advanceTimersByTime(269_000);
    await token();
    expect(endpoint.requests).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    await token();
    expect(endpoint.requests).toHaveLength(2);
  });

  it.each([
    ["a refusal", () => json({ error: "invalid_client" }, 401), /HTTP 401/],
    ["no access_token", () => json({ token_type: "bearer" }), /no access_token/],
  ])("rejects %s with a LedgerError", async (_, reply, message) => {
    const token = clientCredentialsToken({
      tokenUrl: TOKEN_URL,
      clientId: "c",
      clientSecret: "s",
      fetchImpl: tokenEndpoint(reply).fetchImpl,
    });
    const error = await token().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LedgerError);
    expect(String(error)).toMatch(message);
  });
});

describe("cadf validate --ledger configuration", () => {
  it("refuses a token URL without the client id and secret", () => {
    expect(() =>
      declarationFetcherFromEnv({
        CADF_LEDGER_JSON_API_URL: "http://ledger.invalid",
        CADF_LEDGER_OAUTH_TOKEN_URL: TOKEN_URL,
      }),
    ).toThrow(/CADF_LEDGER_OAUTH_CLIENT_ID and CADF_LEDGER_OAUTH_CLIENT_SECRET/);
  });

  it("refuses a missing JSON API URL", () => {
    expect(() => declarationFetcherFromEnv({})).toThrow(/CADF_LEDGER_JSON_API_URL/);
  });
});
