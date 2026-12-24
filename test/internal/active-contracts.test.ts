/** The stream of active contracts, and the two clients that fall back to it. */
import { describe, expect, it } from "vitest";
import { jsonApiLedger } from "../../src/canton/index.js";
import { LIST_LIMIT_CODE, streamActiveContracts } from "../../src/internal/active-contracts.js";
import { jsonApiDeclarationFetcher } from "../../src/validate/index.js";

type Script = (socket: FakeSocket) => void;

/** A WebSocket that plays `script` once the request arrived. */
class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  readonly sent: unknown[] = [];
  closed = false;

  constructor(
    readonly url: string,
    readonly protocols: string[],
    private readonly script: Script,
  ) {
    queueMicrotask(() => this.onopen?.());
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
    this.script(this);
  }
  close() {
    this.closed = true;
  }
}

function sockets(script: Script) {
  const opened: FakeSocket[] = [];
  const webSocket = class extends FakeSocket {
    constructor(url: string, protocols: string[]) {
      super(url, protocols, script);
      opened.push(this);
    }
  } as unknown as typeof WebSocket;
  return { opened, webSocket };
}

const entry = (n: number) => ({ contractEntry: { JsActiveContract: { n } } });
const plays =
  (code: number, ...messages: unknown[]): Script =>
  (socket) => {
    for (const m of messages)
      socket.onmessage?.({ data: typeof m === "string" ? m : JSON.stringify(m) });
    socket.onclose?.({ code });
  };
const stream = (script: Script, signal = AbortSignal.timeout(5_000)) => {
  const { opened, webSocket } = sockets(script);
  const request = { activeAtOffset: 7 };
  const base = "https://ledger.invalid/api/json-api";
  const read = streamActiveContracts({ base, token: "tok", request, signal, webSocket });
  return { opened, read };
};

describe("streamActiveContracts", () => {
  it("sends the request with the token as a subprotocol, and returns every entry", async () => {
    const { opened, read } = stream(plays(1000, entry(1), entry(2)));
    expect(await read).toEqual([entry(1), entry(2)]);
    expect(opened[0]).toMatchObject({
      url: "wss://ledger.invalid/api/json-api/v2/state/active-contracts",
      protocols: ["daml.ws.auth", "jwt.token.tok"],
      sent: [{ activeAtOffset: 7 }],
      closed: true,
    });
  });

  it.each<[string, Script, string]>([
    ["breaks off", plays(1006, entry(1)), "broke off (WebSocket code 1006)"],
    ["holds an error", plays(1000, entry(1), { code: "PERMISSION_DENIED" }), "(PERMISSION_DENIED)"],
    ["holds no JSON", plays(1000, "<html>"), "no JSON"],
  ])("fails, never with a cut list, when the stream %s", async (_, script, message) => {
    await expect(stream(script).read).rejects.toThrow(message);
  });

  it("stops when the caller does", async () => {
    const stop = new AbortController();
    const { opened, read } = stream(() => stop.abort(new Error("stopped")), stop.signal);
    await expect(read).rejects.toThrow("stopped");
    expect(opened[0]?.closed).toBe(true);
    await expect(stream(plays(1000), stop.signal).read).rejects.toThrow("stopped");
  });
});

describe("a list longer than the participant answers over HTTP", () => {
  const PUBLISHER = "p::1220";
  const created = (contractId: string, signatories: string[] | undefined = [PUBLISHER]) => ({
    contractEntry: {
      JsActiveContract: {
        createdEvent: {
          contractId,
          templateId: "t:Cadf.Declaration:CadfDeclaration",
          signatories,
          createArgument: {
            publisher: PUBLISHER,
            observers: [],
            feedId: "f",
            asOf: "2027-01-02T00:00:00Z",
            specVersion: "0.4",
            profiles: [],
            methodologyHash: "a".repeat(64),
            mode: "Root",
            merkleRoot: "b".repeat(64),
            items: [],
            signingKeyId: "k",
            revision: "1",
            supersedes: null,
            history: { size: "1", root: "c".repeat(64), previous: null },
          },
        },
      },
    },
  });
  const refusing = (code: string) =>
    (async (url: string) =>
      url.endsWith("/v2/state/ledger-end")
        ? Response.json({ offset: 7 })
        : Response.json({ code }, { status: 413 })) as unknown as typeof fetch;
  const clients = (code: string, script: Script) => {
    const { opened, webSocket } = sockets(script);
    const options = {
      url: "http://ledger.invalid/",
      fetchImpl: refusing(code),
      webSocketImpl: webSocket,
    };
    const publisher = () =>
      jsonApiLedger(options).getActiveContracts({
        parties: [PUBLISHER],
        templateIds: ["t"],
        includeCreatedEventBlob: false,
        signatory: PUBLISHER,
      });
    const reader = async () =>
      jsonApiDeclarationFetcher(options).listActiveDeclarations?.({
        publisher_party: PUBLISHER,
        feed_id: "f",
      });
    return { opened, publisher, reader };
  };

  it("is read from the stream", async () => {
    const { opened, publisher, reader } = clients(LIST_LIMIT_CODE, plays(1000, created("00a")));
    expect(await publisher()).toEqual([created("00a")]);
    expect(await reader()).toMatchObject([{ contract_id: "00a" }]);
    expect(opened.map((s) => s.sent)).toMatchObject([
      [{ activeAtOffset: 7 }],
      [{ activeAtOffset: 7 }],
    ]);
  });

  it("holds only what the publisher signed", async () => {
    const other = created("00b", ["other::1220"]);
    const { publisher, reader } = clients(LIST_LIMIT_CODE, plays(1000, other, created("00a")));
    expect(await publisher()).toEqual([created("00a")]);
    expect(await reader()).toMatchObject([{ contract_id: "00a" }]);
  });

  it("keeps an entry that does not name its signatories, for the caller to refuse", async () => {
    const unnamed = JSON.parse(JSON.stringify(created("00c")));
    delete unnamed.contractEntry.JsActiveContract.createdEvent.signatories;
    const { publisher } = clients(LIST_LIMIT_CODE, plays(1000, unnamed));
    expect(await publisher()).toEqual([unnamed]);
  });

  it("fails when the stream does, and is not asked for after another refusal", async () => {
    const broken = clients(LIST_LIMIT_CODE, plays(1006));
    await expect(broken.publisher()).rejects.toMatchObject({ code: "ledger_unavailable" });
    await expect(broken.reader()).rejects.toThrow("broke off");
    const refused = clients("SOMETHING_ELSE", plays(1000));
    await expect(refused.publisher()).rejects.toMatchObject({ status: 413 });
    await expect(refused.reader()).rejects.toThrow("HTTP 413 (SOMETHING_ELSE)");
    expect(refused.opened).toEqual([]);
  });
});
