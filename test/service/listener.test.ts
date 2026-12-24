/** The `node:http` side, with the requests a `fetch` cannot send. */
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { nodeListener, setTimeouts } from "../../src/service/listener.js";
import { recordedLog } from "../helpers/service.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function listening(handle: (request: Request) => Promise<Response>) {
  const log = recordedLog();
  const status = async () => ({ feed_id: "f" });
  const server = createServer(
    nodeListener({ handle, origin: "https://feed.example", status, log }),
  );
  setTimeouts(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(() => done()));
  });
  return { port: (server.address() as AddressInfo).port, server, log };
}

/** Sends the request as written and returns everything that comes back. */
function raw(port: number, head: string): Promise<string> {
  return new Promise((done, fail) => {
    const socket = connect(port, "127.0.0.1");
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("end", () => done(text));
    socket.on("error", fail);
    socket.write(`${head}\r\nHost: x\r\nConnection: close\r\n\r\n`);
  });
}

const echo = async (request: Request) =>
  request.method === "HEAD"
    ? new Response(null, { headers: { "content-type": "application/json", etag: '"e"' } })
    : new Response(request.url, { headers: { "content-type": "text/plain" } });

describe("nodeListener", () => {
  it.each(["POST", "DELETE", "TRACE", "PUT"])(
    "answers 405 to %s and logs no failure",
    async (m) => {
      const { port, log } = await listening(echo);
      const answer = await raw(port, `${m} / HTTP/1.1`);
      expect(answer).toMatch(/^HTTP\/1\.1 405 /);
      expect(answer).toMatch(/^allow: GET, HEAD\r$/im);
      expect(log.lines).toEqual([]);
    },
  );

  it.each([
    ["GET /feeds/a.json?since=2 HTTP/1.1", "https://feed.example/feeds/a.json?since=2"],
    ["GET http://other.example/a?b=c HTTP/1.1", "https://feed.example/a?b=c"],
    ["GET //evil.example/a HTTP/1.1", "https://feed.example//evil.example/a"],
  ])("serves %s as a path of its own origin", async (line, url) => {
    const { port } = await listening(echo);
    expect(await raw(port, line)).toMatch(
      new RegExp(`^HTTP/1\\.1 200 [\\s\\S]*\\r\\n\\r\\n${url.replace(/[?.]/g, "\\$&")}$`),
    );
  });

  it("answers 400 to a target that is no path", async () => {
    const { port, log } = await listening(echo);
    expect(await raw(port, "OPTIONS * HTTP/1.1")).toMatch(/^HTTP\/1\.1 400 /);
    expect(log.lines).toEqual([]);
  });

  it("answers /healthz with any query, and /status", async () => {
    const { port } = await listening(() => Promise.reject(new Error("storage is gone")));
    expect(await raw(port, "GET /healthz?probe=1 HTTP/1.1")).toMatch(/^HTTP\/1\.1 200 [\s\S]*ok$/);
    const head = await raw(port, "HEAD /healthz HTTP/1.1");
    expect(head).toMatch(/content-length: 2\r\n/i);
    expect(head.endsWith("\r\n\r\n")).toBe(true);
    expect(await raw(port, "GET /status HTTP/1.1")).toMatch(/\{"feed_id":"f"\}\n$/);
  });

  it("sends a body with its length, and a HEAD with neither a body nor chunks", async () => {
    const { port } = await listening(echo);
    const get = await raw(port, "GET /a HTTP/1.1");
    expect(get).toMatch(/^content-length: 22\r$/im);
    expect(get).not.toMatch(/transfer-encoding/i);
    const head = await raw(port, "HEAD /a HTTP/1.1");
    expect(head).toMatch(/^etag: "e"\r$/im);
    expect(head).not.toMatch(/transfer-encoding|content-length: 0/i);
    expect(head.endsWith("\r\n\r\n")).toBe(true);
  });

  it("answers 500 when the handler fails, and logs where and what class, not why", async () => {
    const { port, log } = await listening(() => Promise.reject(new TypeError("dsn=secret")));
    const answer = await raw(port, `GET /${"a".repeat(300)} HTTP/1.1`);
    expect(answer).toMatch(/^HTTP\/1\.1 500 [\s\S]*internal error$/);
    expect(log.lines).toEqual([
      {
        level: "error",
        message: "cadf request failed",
        data: { method: "GET", path: `/${"a".repeat(199)}...`, error: "TypeError" },
      },
    ]);
  });
});

it("sets every timeout of the server", async () => {
  const { server } = await listening(echo);
  expect(server.headersTimeout).toBe(15_000);
  expect(server.requestTimeout).toBe(30_000);
  expect(server.keepAliveTimeout).toBe(65_000);
  expect(server.timeout).toBe(120_000);
});
