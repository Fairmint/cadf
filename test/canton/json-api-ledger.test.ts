import { describe, expect, it } from "vitest";
import {
  CantonDeclarationLedger,
  JsonApiLedgerError,
  jsonApiLedger,
} from "../../src/canton/index.js";
import { isInactiveContractError, isReplayError } from "../../src/canton/ledger.js";
import { errorContext, MemoryStore, runSnapshot } from "../../src/publisher/index.js";
import { FEED_START, feedEnv } from "../helpers/feed.js";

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

  it("submits as the given user, which an open ledger needs", async () => {
    const bodies: { commands: { userId?: string } }[] = [];
    const api = jsonApiLedger({
      url: "http://ledger.invalid",
      userId: "publisher-user",
      fetchImpl: (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({ transaction: {} });
      }) as typeof fetch,
    });
    await api.submitAndWaitForTransaction({ commands: [], commandId: "c" } as never);
    expect(bodies[0]?.commands.userId).toBe("publisher-user");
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

  const refusedBy = (options: Partial<Parameters<typeof jsonApiLedger>[0]>) =>
    jsonApiLedger({ url: "http://ledger.invalid", ...options })
      .getActiveContracts({ parties: ["p"], templateIds: ["t"], includeCreatedEventBlob: false })
      .catch((e: unknown) => e);
  const answers = (answer: () => Response | Promise<Response>) =>
    refusedBy({ fetchImpl: (async () => answer()) as typeof fetch });
  const fails = (error: Error) => () => {
    throw error;
  };

  it.each<[string, () => Promise<unknown>, object]>([
    [
      "a refusal",
      () => answers(() => new Response("no", { status: 503 })),
      { code: "ledger_unavailable", status: 503 },
    ],
    [
      "no connection",
      () => answers(fails(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }))),
      {
        code: "ledger_unavailable",
        status: null,
        message: expect.stringContaining("fetch failed"),
      },
    ],
    [
      "a timeout",
      () =>
        refusedBy({
          timeoutMs: 1,
          fetchImpl: ((_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            })) as typeof fetch,
        }),
      { code: "ledger_unavailable", status: null, cause: { name: "TimeoutError" } },
    ],
    [
      "an answer that breaks off",
      () =>
        answers(
          () =>
            new Response(
              new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }),
            ),
        ),
      { code: "ledger_unavailable", status: null, cause: { message: "terminated" } },
    ],
    [
      "no token",
      () => refusedBy({ token: async () => fails(new Error("token endpoint down"))() }),
      { code: "ledger_unavailable", status: null, cause: { message: "token endpoint down" } },
    ],
    [
      "an answer that is no JSON",
      () => answers(() => new Response("<html>")),
      { code: "ledger_answer_invalid", status: 200 },
    ],
    [
      "a ledger end with no offset",
      () => answers(() => Response.json({})),
      { code: "ledger_answer_invalid", status: null },
    ],
  ])("gives %s a code to alert on", async (_what, run, expected) => {
    const error = await run();
    expect(error).toBeInstanceOf(JsonApiLedgerError);
    expect(error).toMatchObject(expected);
    // The anchor reads the text of an error: these words name no Canton error.
    expect(isReplayError(error) || isInactiveContractError(error)).toBe(false);
  });

  it("names the code and the step of a run that an outage stopped", async () => {
    const { api } = client(() => new Response("no", { status: 503 }));
    const ledger = new CantonDeclarationLedger({ api, publisherParty: "p::1220ab" });
    const { ctx } = feedEnv(new MemoryStore(), { ledger: () => ledger });
    const error = await runSnapshot(ctx, FEED_START).catch((e: unknown) => e);
    expect(errorContext(error)).toEqual({ code: "ledger_unavailable", step: "log" });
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
