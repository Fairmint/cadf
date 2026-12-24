/**
 * Runs the Code tab's browser snippet in-process against the synthetic
 * example publisher, with `fetch`, `localStorage` and `console` stubbed.
 */
import * as cadf from "@fairmint/cadf";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BASE, type FakePublisher, fakePublisher } from "../../test/consumer/publisher";
import { browserSnippet } from "../src/lib/snippets";

const IMPORT_LINE = 'import { followFeed } from "@fairmint/cadf";';

type Runner = (
  module: typeof cadf,
  storage: Pick<Storage, "getItem" | "setItem">,
  log: Pick<Console, "log" | "table" | "error">,
) => Promise<void>;

function compile(source: string): Runner {
  if (!source.includes(IMPORT_LINE)) throw new Error("the snippet's import line changed");
  const body = source.replace(IMPORT_LINE, "const { followFeed } = cadf;");
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
    ...args: string[]
  ) => Runner;
  return new AsyncFunction("cadf", "localStorage", "console", body);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The snippet against `pub`, with its own storage and console. */
function harness(pub: FakePublisher, feedId: string | null) {
  vi.stubGlobal("fetch", async (url: string, init: { headers?: Record<string, string> }) => {
    const r = await pub.fetch(url, { method: "GET", headers: init?.headers ?? {} });
    const etag = r.headers.get("etag");
    return new Response(r.status === 304 ? null : await r.text(), {
      status: r.status,
      headers: etag ? { etag } : {},
    });
  });
  const saved = new Map<string, string>();
  const storage = {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => {
      saved.set(k, v);
    },
  };
  const lines: string[] = [];
  const errors: unknown[] = [];
  const tables: { metric: string; value: string }[][] = [];
  const log = {
    log: (message: string) => {
      lines.push(message);
    },
    error: (...args: unknown[]) => {
      errors.push(...args);
    },
    table: (rows: { metric: string; value: string }[]) => {
      tables.push(rows);
    },
  };
  const snippet = compile(browserSnippet(BASE, feedId));
  return { saved, storage, lines, errors, tables, run: () => snippet(cadf, storage, log) };
}

describe("the browser snippet", () => {
  it("shows the newest verified values, and reads only what is new on the next load", async () => {
    const pub = fakePublisher();
    const { lines, errors, tables, run } = harness(pub, "example-equity");
    await run();
    expect(lines).toEqual(["7 newly verified items"]);
    expect(tables.at(-1)?.map((r) => r.metric)).toContain("example.com/issuers_count");
    pub.log.length = 0;
    await run();
    expect(lines.at(-1)).toBe("0 newly verified items");
    expect(pub.log).toContain("/example-equity/feed.json?since=i8");
    expect(errors).toEqual([]);
    expect(tables.at(-1)).toEqual(tables.at(-2));
  });

  it("verifies on a later load the items a transient archive failure left pending", async () => {
    const pub = fakePublisher();
    const { saved, lines, errors, tables, run } = harness(pub, null);
    pub.model.failPaths.add("/example-equity/archive/2027-01-01T00:00:00Z");
    await run();
    expect(lines).toEqual(["0 newly verified items"]);
    expect(tables.at(-1)).toEqual([]);
    expect(String(errors[0])).toContain(
      "/example-equity/archive/2027-01-01T00:00:00Z answered HTTP 500",
    );
    pub.model.failPaths.clear();
    await run();
    expect(lines.at(-1)).toBe("7 newly verified items");
    const state = JSON.parse([...saved.values()][0] ?? "null") as cadf.FollowState;
    const store = cadf.ItemStore.fromJSON(state.store);
    expect(store.pending()).toEqual([]);
    expect(store.items()).toHaveLength(7);
  });

  it("still shows the values when the browser's storage is full", async () => {
    const { storage, lines, errors, tables, run } = harness(fakePublisher(), null);
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    await run();
    expect(lines).toEqual(["7 newly verified items"]);
    expect(tables.at(-1)?.length).toBeGreaterThan(0);
    expect(String(errors[0])).toContain("the state was not saved");
  });
});
