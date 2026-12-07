/**
 * Runs the publisher quickstart (`examples/publish-and-serve.ts`) as written,
 * against this repository's source.
 */
import { expect, it, vi } from "vitest";

it("examples/publish-and-serve.ts publishes, serves and verifies a week of a feed", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const table = vi.spyOn(console, "table").mockImplementation(() => {});
  try {
    await import("../examples/publish-and-serve.js");
    expect(log).toHaveBeenCalledWith("7 of 7 items verified");
    const rows = table.mock.calls[0]?.[0] as { metric: string; value: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metric).toBe("example.com/widgets_count");
    expect(rows[0]?.value).toMatch(/^10\d\d$/);
  } finally {
    log.mockRestore();
    table.mockRestore();
  }
});
