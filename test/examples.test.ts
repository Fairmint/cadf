/**
 * Runs the publisher quickstart (`examples/publish-and-serve.ts`) as written,
 * against this repository's source.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";

it("examples/publish-and-serve.ts publishes, serves and verifies a week of a point and a flow", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const table = vi.spyOn(console, "table").mockImplementation(() => {});
  try {
    await import("../examples/publish-and-serve.js");
    expect(log).toHaveBeenCalledWith("23 of 23 items verified");
    expect(log).toHaveBeenCalledWith("history log: 8 snapshots, verified");
    const rows = table.mock.calls[0]?.[0] as {
      metric: string;
      grade: string;
      value: string;
      period: string;
    }[];
    expect(rows.map((r) => `${r.metric} ${r.grade}`.trim()).sort()).toEqual([
      "example-warehouse/shipped",
      "example-warehouse/stock premium",
      "example-warehouse/stock standard",
    ]);
    const stock = (grade: string) => rows.find((r) => r.grade === grade);
    expect(stock("standard")?.value).toMatch(/^10\d\d$/);
    expect(stock("premium")?.value).toMatch(/^2\d\d$/);
    expect(stock("premium")?.period).toBe("");
    // The flow's latest item is yesterday's amount: one daily period, ending at today's start.
    const shipped = rows.find((r) => r.metric === "example-warehouse/shipped");
    const today = `${new Date().toISOString().slice(0, 10)}T00:00:00Z`;
    expect(shipped?.value).toBe("40");
    expect(shipped?.period).toMatch(new RegExp(`T00:00:00Z/${today}$`));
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
