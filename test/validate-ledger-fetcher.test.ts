import { describe, expect, it } from "vitest";
import type { ArchiveDeclaration } from "../src/core/types.js";
import { jsonApiDeclarationFetcher, LedgerError } from "../src/validate/index.js";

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
  log_index: "0",
  history: { size: "1", root: "c".repeat(64), previous: null },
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

describe("jsonApiDeclarationFetcher.listActiveDeclarations", () => {
  const argument = (feedId: string, history: unknown) => ({
    publisher: PARTY,
    observers: [],
    feedId,
    asOf: "2027-01-02T00:00:00Z",
    specVersion: "0.4",
    profiles: [],
    methodologyHash: "a".repeat(64),
    mode: "Root",
    merkleRoot: "b".repeat(64),
    items: [],
    signingKeyId: "k",
    supersedes: null,
    history,
  });
  const active = (
    contractId: string,
    feedId: string,
    history: unknown,
    signatories: unknown = [PARTY],
  ) => ({
    contractEntry: {
      JsActiveContract: {
        createdEvent: {
          contractId,
          templateId: "t:Cadf.Declaration:CadfDeclaration",
          signatories,
          createArgument: argument(feedId, history),
        },
      },
    },
  });

  it("reads the active declarations of the feed at the ledger end, as the publisher", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const fetcher = jsonApiDeclarationFetcher({
      url: "http://ledger.invalid/",
      fetchImpl: (async (url: string, init: RequestInit) => {
        requests.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
        if (url.endsWith("/v2/state/ledger-end")) return Response.json({ offset: 42 });
        return Response.json([
          active("00a", "example-equity", { size: "2", root: "c".repeat(64), previous: "00z" }),
          active("00b", "other-feed", null),
        ]);
      }) as typeof fetch,
    });
    const listed = await fetcher.listActiveDeclarations?.({
      publisher_party: PARTY,
      feed_id: "example-equity",
    });
    expect(listed?.map((l) => [l.contract_id, l.declaration.history?.size])).toEqual([
      ["00a", "2"],
    ]);
    expect(requests.map((r) => r.url)).toEqual([
      "http://ledger.invalid/v2/state/ledger-end",
      "http://ledger.invalid/v2/state/active-contracts",
    ]);
    expect(requests[1]?.body).toMatchObject({
      activeAtOffset: 42,
      eventFormat: {
        filtersByParty: {
          [PARTY]: {
            cumulative: [
              {
                identifierFilter: {
                  TemplateFilter: {
                    value: { templateId: "#cadf-declaration:Cadf.Declaration:CadfDeclaration" },
                  },
                },
              },
            ],
          },
        },
      },
    });
  });

  it("leaves out what the publisher did not sign, and needs to know who signed", async () => {
    const listing = (...entries: unknown[]) =>
      jsonApiDeclarationFetcher({
        url: "http://ledger.invalid",
        fetchImpl: (async (url: string) =>
          Response.json(
            url.endsWith("/v2/state/ledger-end") ? { offset: 42 } : entries,
          )) as unknown as typeof fetch,
      }).listActiveDeclarations?.({ publisher_party: PARTY, feed_id: "example-equity" });
    const history = { size: "1", root: "c".repeat(64), previous: null };
    const own = active("00a", "example-equity", history);
    const others = active("00b", "example-equity", "not a history", ["another::1220"]);
    expect((await listing(own, others))?.map((l) => l.contract_id)).toEqual(["00a"]);
    await expect(listing(active("00a", "example-equity", history, null))).rejects.toThrow(
      "does not name its signatories",
    );
  });

  it("throws when the ledger refuses the listing", async () => {
    const f = fetcherAnswering(403, JSON.stringify({ code: "PERMISSION_DENIED" }));
    await expect(
      f.listActiveDeclarations?.({ publisher_party: PARTY, feed_id: "example-equity" }),
    ).rejects.toThrow("HTTP 403 (PERMISSION_DENIED)");
  });
});

describe("jsonApiDeclarationFetcher create reads", () => {
  const ctx = { publisher_party: PARTY, declaration };
  const argument = {
    publisher: PARTY,
    observers: [],
    feedId: "example-equity",
    asOf: "2027-01-02T00:00:00Z",
    specVersion: "0.4",
    profiles: [],
    methodologyHash: "a".repeat(64),
    mode: "Root",
    merkleRoot: "b".repeat(64),
    items: [],
    signingKeyId: "k",
    supersedes: null,
    history: { size: "3", root: "c".repeat(64), previous: "00prev" },
  };
  const events = {
    created: {
      createdEvent: {
        templateId: "t:Cadf.Declaration:CadfDeclaration",
        signatories: ["another::1220"],
        createArgument: argument,
        offset: 7,
      },
    },
    archived: { archivedEvent: { templateId: "t:Cadf.Declaration:CadfDeclaration", offset: 9 } },
  };
  function ledger(update: Response) {
    const asked: { url: string; body: unknown }[] = [];
    const fetcher = jsonApiDeclarationFetcher({
      url: "http://ledger.invalid",
      fetchImpl: (async (url: string, init: RequestInit) => {
        asked.push({ url, body: JSON.parse(String(init.body)) });
        return url.endsWith("/v2/updates/update-by-offset") ? update : Response.json(events);
      }) as typeof fetch,
    });
    return { fetcher, asked };
  }

  it("reads an archived declaration's create and its update while the participant holds it", async () => {
    const { fetcher, asked } = ledger(
      Response.json({
        update: {
          Transaction: { value: { updateId: "1220u", recordTime: "2027-01-02T00:31:00Z" } },
        },
      }),
    );
    expect(fetcher.readsArchived).toBe(true);
    const lookup = await fetcher.fetchDeclaration("00abc", ctx);
    expect(lookup).toMatchObject({
      status: "archived",
      // As the ledger names them, whatever the contract's own `publisher` says.
      signatories: ["another::1220"],
      declaration: { history: { size: "3", previous: "00prev" } },
      created: { update_id: "1220u", record_time: "2027-01-02T00:31:00Z" },
    });
    expect(asked[1]?.body).toMatchObject({ offset: 7 });
  });

  it("notes a create whose update was pruned instead of failing the lookup", async () => {
    const { fetcher } = ledger(
      new Response(JSON.stringify({ code: "PARTICIPANT_PRUNED_DATA_ACCESSED" }), { status: 400 }),
    );
    const lookup = await fetcher.fetchDeclaration("00abc", ctx);
    expect(lookup.status).toBe("archived");
    expect(lookup).not.toHaveProperty("created");
    expect(lookup).toMatchObject({
      warnings: [expect.stringMatching(/PARTICIPANT_PRUNED_DATA_ACCESSED/)],
    });
  });
});
