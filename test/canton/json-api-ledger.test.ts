import { describe, expect, it } from "vitest";
import {
  CantonDeclarationLedger,
  JsonApiLedgerError,
  jsonApiLedger,
} from "../../src/canton/index.js";
import { isInactiveContractError, isReplayError } from "../../src/canton/ledger.js";

function client(answer: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = jsonApiLedger({
    url: "http://ledger.invalid/",
    token: async () => "tok",
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer(url, init);
    }) as typeof fetch,
  });
  return { api, calls };
}

describe("jsonApiLedger", () => {
  it("submits the commands with the transaction format and a bearer token", async () => {
    const { api, calls } = client(() => Response.json({ transaction: {} }));
    const transactionFormat = { eventFormat: { verbose: true } } as never;
    await api.submitAndWaitForTransaction({
      commands: [],
      commandId: "c",
      submissionId: "s",
      actAs: ["p"],
      packageIdSelectionPreference: ["pkg"],
      transactionFormat,
    });
    expect(calls[0]?.url).toBe("http://ledger.invalid/v2/commands/submit-and-wait-for-transaction");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer tok");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      commands: {
        commands: [],
        commandId: "c",
        submissionId: "s",
        actAs: ["p"],
        packageIdSelectionPreference: ["pkg"],
      },
      transactionFormat,
    });
  });

  it("lists active contracts at the ledger end, as the given parties", async () => {
    const { api, calls } = client((url) =>
      url.endsWith("/v2/state/ledger-end") ? Response.json({ offset: 7 }) : Response.json([]),
    );
    await api.getActiveContracts({
      parties: ["p"],
      templateIds: ["#cadf-declaration:Cadf.Declaration:CadfDeclaration"],
      includeCreatedEventBlob: false,
    });
    expect(calls.map((c) => c.init.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(String(calls[1]?.init.body))).toMatchObject({
      activeAtOffset: 7,
      eventFormat: {
        filtersByParty: {
          p: {
            cumulative: [
              {
                identifierFilter: {
                  TemplateFilter: {
                    value: {
                      templateId: "#cadf-declaration:Cadf.Declaration:CadfDeclaration",
                      includeCreatedEventBlob: false,
                    },
                  },
                },
              },
            ],
          },
        },
      },
    });
  });

  it("throws with the Canton error code in the message, which the anchor recovers from", async () => {
    const duplicate = client(
      () => new Response(JSON.stringify({ code: "DUPLICATE_COMMAND" }), { status: 409 }),
    );
    const error = await duplicate.api
      .getUpdateByOffset({ offset: 1, updateFormat: {} as never })
      .catch((e: unknown) => e);
    expect(isReplayError(error)).toBe(true);
    const inactive = client(
      () => new Response(JSON.stringify({ code: "CONTRACT_NOT_FOUND" }), { status: 404 }),
    );
    expect(
      isInactiveContractError(
        await inactive.api
          .getUpdateByOffset({ offset: 1, updateFormat: {} as never })
          .catch((e: unknown) => e),
      ),
    ).toBe(true);
  });

  it("names the status of a refusal, and an answer that is no JSON", async () => {
    const now = (body: string, status: number) =>
      client(() => new Response(body, { status }))
        .api.now?.()
        .catch((e: unknown) => e);
    const refused = await now("no", 503);
    expect(refused).toBeInstanceOf(JsonApiLedgerError);
    expect(refused).toMatchObject({ status: 503, message: expect.stringContaining("HTTP 503") });
    expect(await now("<html>", 200)).toMatchObject({ status: 200 });
  });

  it("reads the participant's time from the Date header, for the publisher's clock check", async () => {
    const at = (headers: Record<string, string>) =>
      new CantonDeclarationLedger({
        api: client(() => Response.json({ offset: 7 }, { headers })).api,
        publisherParty: "p::1220ab",
      }).now();
    expect(await at({ date: "Tue, 05 Jan 2027 00:31:07 GMT" })).toEqual(
      new Date("2027-01-05T00:31:07Z"),
    );
    expect(await at({})).toBeNull();
    expect(await at({ date: "soon" })).toBeNull();
  });
});
