import { describe, expect, it } from "vitest";
import type { ArchiveDeclaration } from "../src/core/types.js";
import { jsonApiDeclarationFetcher, LedgerError } from "../src/validate/ledger.js";

const PARTY = `example-publisher::1220${"ab".repeat(32)}`;
const declaration: ArchiveDeclaration = {
  contract_id: "00abc",
  update_id: "1220u",
  record_time: "2027-01-02T00:31:00Z",
  mode: "root",
  merkle_root: "b".repeat(64),
  tree_size: "1",
  created_event_blob: null,
  supersedes: null,
};

function fetcherAnswering(status: number, body: string) {
  return jsonApiDeclarationFetcher({
    url: "http://ledger.invalid",
    fetchImpl: (async () => new Response(body, { status })) as typeof fetch,
  });
}

describe("jsonApiDeclarationFetcher error mapping", () => {
  const ctx = { publisher_party: PARTY, declaration };

  it("reports not found only for the ledger's CONTRACT_EVENTS_NOT_FOUND", async () => {
    const f = fetcherAnswering(404, JSON.stringify({ code: "CONTRACT_EVENTS_NOT_FOUND" }));
    expect((await f.fetchDeclaration("00abc", ctx)).status).toBe("not_found");
  });

  it("throws on a 404 that is not the ledger's (a wrong URL behind a proxy)", async () => {
    const f = fetcherAnswering(404, "Cannot POST /v2/events/events-by-contract-id");
    await expect(f.fetchDeclaration("00abc", ctx)).rejects.toThrow(LedgerError);
    await expect(f.fetchDeclaration("00abc", ctx)).rejects.toThrow("HTTP 404");
  });

  it.each([
    [404, "PACKAGE_NOT_FOUND"],
    [400, "PARTY_NOT_FOUND"],
    [403, "USER_NOT_FOUND"],
  ])("throws on HTTP %i %s, naming the code", async (status, code) => {
    const f = fetcherAnswering(status, JSON.stringify({ code, cause: "x" }));
    await expect(f.fetchDeclaration("00abc", ctx)).rejects.toThrow(`HTTP ${status} (${code})`);
  });
});
