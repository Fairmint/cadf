/**
 * The active contracts of a Ledger JSON API v2 participant over its WebSocket
 * stream. The plain HTTP request for them refuses an answer longer than the
 * participant's `http-list-max-elements-limit` (200 by default); the stream
 * has no limit, and Canton 3.4 has no paged request.
 */
import { errorText, isRecord } from "./util.js";

/** The code with which the HTTP request refuses a list longer than the participant's limit. */
export const LIST_LIMIT_CODE = "JSON_API_MAXIMUM_LIST_ELEMENTS_NUMBER_REACHED";

const PATH = "/v2/state/active-contracts";
const NORMAL_CLOSURE = 1000;

/** The options of {@link streamActiveContracts}. */
export interface ActiveContractsStreamOptions {
  /** The Ledger JSON API's base URL (`http` or `https`), without a trailing slash. */
  base: string;
  token: string | null;
  /** The body of the HTTP request: `eventFormat` and `activeAtOffset`. */
  request: unknown;
  /** Lists only the contracts this party signed. The others are dropped as they arrive. */
  signatory?: string | undefined;
  signal: AbortSignal;
  /** Default: `globalThis.WebSocket`. */
  webSocket?: typeof WebSocket | undefined;
}

/** Whether an entry names its signatories and `party` is not one of them. */
function signedByOthers(entry: Record<string, unknown>, party: string): boolean {
  const js = isRecord(entry.contractEntry) ? entry.contractEntry.JsActiveContract : undefined;
  const event = isRecord(js) ? js.createdEvent : undefined;
  return isRecord(event) && Array.isArray(event.signatories) && !event.signatories.includes(party);
}

/**
 * Every entry of the stream (with `signatory`, less those only others signed), as the HTTP request would list them. It resolves
 * only once the participant ended the stream itself, so never with a cut list.
 */
export function streamActiveContracts(options: ActiveContractsStreamOptions): Promise<unknown[]> {
  const { base, token, request, signatory, signal } = options;
  const Socket = options.webSocket ?? globalThis.WebSocket;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    // The JSON API takes a WebSocket's token as a subprotocol, not as a header.
    const socket = new Socket(`${base.replace(/^http/i, "ws")}${PATH}`, [
      "daml.ws.auth",
      ...(token ? [`jwt.token.${token}`] : []),
    ]);
    const entries: unknown[] = [];
    const settle = (finish: () => void) => {
      signal.removeEventListener("abort", onAbort);
      finish();
      socket.close();
    };
    const fail = (why: string) =>
      settle(() => reject(new Error(`the stream of active contracts ${why}`)));
    const onAbort = () => settle(() => reject(signal.reason));
    signal.addEventListener("abort", onAbort);
    socket.onopen = () => socket.send(JSON.stringify(request));
    socket.onmessage = ({ data }) => {
      let entry: unknown;
      try {
        entry = JSON.parse(String(data));
      } catch (e) {
        return fail(`held a message that is no JSON: ${errorText(e)}`);
      }
      // An error arrives as a message of its own, before a normal close.
      if (isRecord(entry) && "contractEntry" in entry) {
        if (signatory === undefined || !signedByOthers(entry, signatory)) entries.push(entry);
      } else fail(`failed${isRecord(entry) && entry.code ? ` (${String(entry.code)})` : ""}`);
    };
    socket.onclose = ({ code }) =>
      code === NORMAL_CLOSURE
        ? settle(() => resolve(entries))
        : fail(`broke off (WebSocket code ${code})`);
  });
}
