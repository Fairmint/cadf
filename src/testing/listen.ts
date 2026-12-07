/**
 * Serves a fetch-style handler on a local HTTP server, on a free port.
 * `node:http` is reached through `process.getBuiltinModule` (Node.js 22.3+),
 * not an import, so the test feed still bundles for a browser. Only the few
 * members used are typed here, so it needs no Node.js types.
 */

interface IncomingMessage {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

interface ServerResponse {
  writeHead(status: number, headers?: Record<string, string>): ServerResponse;
  end(body?: Uint8Array): void;
}

interface HttpServer {
  listen(port: number, host: string, callback: () => void): void;
  once(event: "error", callback: (error: Error) => void): void;
  address(): { port: number } | string | null;
  closeAllConnections(): void;
  close(callback: (error?: Error) => void): void;
}

interface Http {
  createServer(listener: (req: IncomingMessage, res: ServerResponse) => Promise<void>): HttpServer;
}

function nodeHttp(): Http {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const http = proc?.getBuiltinModule?.("node:http") as Http | undefined;
  if (!http) throw new Error("listen needs Node.js 22.3 or later; elsewhere, pass `fetch` instead");
  return http;
}

export async function listen(
  handler: (request: Request) => Promise<Response>,
): Promise<{ origin: string; close(): Promise<void> }> {
  let origin = "";
  const server = nodeHttp().createServer(async (req, res) => {
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const response = await handler(
        new Request(`${origin}${req.url ?? "/"}`, { method: req.method ?? "GET", headers }),
      );
      const out: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        out[name] = value;
      });
      res.writeHead(response.status, out);
      res.end(new Uint8Array(await response.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no local port");
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}
