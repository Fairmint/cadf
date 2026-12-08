/**
 * Runs the publisher quickstart (`examples/publish-and-serve.ts`) as written,
 * against this repository's source.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";

it("examples/publish-and-serve.ts publishes, serves and verifies a week of a feed", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const table = vi.spyOn(console, "table").mockImplementation(() => {});
  try {
    await import("../examples/publish-and-serve.js");
    expect(log).toHaveBeenCalledWith("7 of 7 items verified");
    expect(log).toHaveBeenCalledWith("history log: 7 snapshots, verified");
    const rows = table.mock.calls[0]?.[0] as { metric: string; value: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metric).toBe("example.com/widgets_count");
    expect(rows[0]?.value).toMatch(/^10\d\d$/);
  } finally {
    log.mockRestore();
    table.mockRestore();
  }
});

it("the quickstart's node:http listener answers 500 when the handler rejects", async () => {
  const { nodeListener } = await import("../examples/publish-and-serve.js");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const server = createServer(
    nodeListener(() => Promise.reject(new Error("database unreachable")), "http://x"),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/.well-known/canton-asset-feed.json`, {
      signal: AbortSignal.timeout(5000),
    });
    expect(res.status).toBe(500);
  } finally {
    error.mockRestore();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
