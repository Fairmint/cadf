/**
 * The service's HTTP side: `node:http` around a Fetch API handler, plus the
 * two routes that are about the process and not the feed (`/healthz`,
 * `/status`).
 */
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { type AlertLog, errorLogFields } from "../runtime/alerts.js";

export interface ListenerOptions {
  /** Serves the feed. */
  handle: (request: Request) => Promise<Response>;
  /** The origin requests are made absolute with. */
  origin: string;
  /** The body of `/status`. */
  status: () => Promise<unknown>;
  log: AlertLog;
}

const METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MAX_LOGGED_PATH = 200;

/** A request path as a log may hold it: no control characters, and not endless. */
export function loggablePath(path: string): string {
  const printable = path.replace(/[^\x20-\x7e]/g, "?");
  return printable.length > MAX_LOGGED_PATH
    ? `${printable.slice(0, MAX_LOGGED_PATH)}...`
    : printable;
}

/**
 * The path and query of a request line, or null for one that names neither
 * (`*`, or no URL). A proxy may send the absolute form (RFC 9112 3.2.2); its
 * host is not looked at, as the `Host` header is not.
 */
function targetOf(url: string): URL | null {
  const path = url.startsWith("/") ? url : /^https?:\/\/[^/?#]*(.*)$/i.exec(url)?.[1];
  if (path === undefined || !URL.canParse(`http://host${path}`)) return null;
  // Built from text: `new URL(path, base)` would read `//host/x` as another host.
  return new URL(`http://host${path}`);
}

function send(res: ServerResponse, status: number, body: string, type = "text/plain"): void {
  const bytes = Buffer.from(body);
  res.writeHead(status, {
    "content-type": type,
    "content-length": String(bytes.length),
    "cache-control": "no-store",
  });
  // Node.js leaves the body out for HEAD.
  res.end(bytes);
}

async function answer(
  req: IncomingMessage,
  res: ServerResponse,
  options: ListenerOptions,
): Promise<void> {
  const method = req.method ?? "GET";
  // `Request` cannot be built for TRACE or CONNECT.
  if (!METHODS.has(method)) {
    res.setHeader("allow", "GET, HEAD");
    return send(res, 405, "method not allowed");
  }
  const target = targetOf(req.url ?? "/");
  if (!target) return send(res, 400, "bad request target");
  if (target.pathname === "/healthz") return send(res, 200, "ok");
  if (target.pathname === "/status")
    return send(res, 200, `${JSON.stringify(await options.status())}\n`, "application/json");
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (typeof value === "string") headers.set(name, value);
  const response = await options.handle(
    new Request(`${options.origin}${target.pathname}${target.search}`, { method, headers }),
  );
  const out = Object.fromEntries(response.headers);
  if (response.body === null) {
    res.writeHead(response.status, out).end();
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  res.writeHead(response.status, { ...out, "content-length": String(bytes.length) }).end(bytes);
}

/**
 * A `node:http` listener. An error that reaches it is the host's (a reader
 * that cannot reach its storage): it answers 500 and logs the method, the
 * path and the error's class, never its message.
 */
export function nodeListener(options: ListenerOptions) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await answer(req, res, options);
    } catch (error) {
      options.log.error("cadf request failed", {
        method: req.method,
        path: loggablePath(req.url ?? ""),
        ...errorLogFields(error),
      });
      if (res.headersSent) res.destroy();
      else send(res, 500, "internal error");
    }
  };
}

/**
 * Limits for a server that a slow or silent client must not hold: Node.js
 * has its own, which differ between versions. `keepAliveTimeout` is longer
 * than the usual 60 s of a load balancer, which would otherwise reuse a
 * connection the server is just closing.
 */
export function setTimeouts(server: Server): void {
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  // No byte in either direction for this long.
  server.timeout = 120_000;
}
