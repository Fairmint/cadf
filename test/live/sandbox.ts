/**
 * What the live tests need of a local Canton ledger: `scripts/test-ledger.ts`
 * starts a sandbox and names its Ledger JSON API in `CADF_TEST_LEDGER_URL`.
 * Without that variable the live tests are skipped.
 */
import { createServer } from "node:net";
import { isRecord } from "../../src/internal/util.js";

/** A trailing slash or none; an open ledger (no token). */
export const LEDGER_URL = process.env.CADF_TEST_LEDGER_URL?.trim() || null;

export async function call(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${LEDGER_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} answered HTTP ${res.status}: ${text}`);
  return JSON.parse(text);
}

/** A new party each call, so tests can run again and again on one sandbox. */
export async function newParty(hint: string): Promise<string> {
  const partyIdHint = `${hint}-${crypto.randomUUID()}`;
  const body = await call("/v2/parties", { partyIdHint, identityProviderId: "" });
  const party = isRecord(body) && isRecord(body.partyDetails) ? body.partyDetails.party : null;
  if (typeof party !== "string") throw new Error("the sandbox allocated no party");
  return party;
}

/** A port nothing listens on: the feed's base URL must be known before it is served. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  await new Promise((done) => server.close(done));
  if (address === null || typeof address === "string") throw new Error("no local port");
  return address.port;
}

/** An open ledger takes any name; a command has to give one. */
export const USER = "cadf-test";
