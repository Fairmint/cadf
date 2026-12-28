/** The ledger client `cadf serve` makes from its `CADF_LEDGER_*` variables. */
import { afterEach, expect, it, vi } from "vitest";
import { ledgerFromEnv } from "../../src/service/parts.js";

afterEach(() => void vi.unstubAllGlobals());

it("submits as CADF_LEDGER_USER_ID, which an open ledger needs", async () => {
  const users: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/ledger-end")) return Response.json({ offset: 0 });
    if (url.endsWith("/active-contracts")) return Response.json([]);
    users.push(JSON.parse(String(init.body)).commands.userId);
    return new Response("stop here", { status: 503 });
  });
  const env = { CADF_LEDGER_JSON_API_URL: "http://ledger.invalid", CADF_LEDGER_USER_ID: "ops" };
  const ledger = await ledgerFromEnv(env, "publisher::1220", { now: () => new Date() }, false);
  const args = { observers: [], profiles: [], items: [], history: {} } as never;
  await expect(ledger.createDeclaration(args, "c")).rejects.toThrow("503");
  expect(users).toEqual(["ops"]);
});
