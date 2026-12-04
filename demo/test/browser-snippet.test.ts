/**
 * Runs the Integrate tab's browser snippet in-process against the synthetic
 * example publisher, with `fetch`, `localStorage` and `console` stubbed: a
 * run whose archive fetch fails stores the items unverified and moves the
 * cursor on, and the next run (nothing new to poll) still verifies them.
 */
import * as cadf from "@fairmint/cadf/consumer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserSnippet } from "../src/lib/snippets";
import { BASE, fakePublisher } from "./fake-publisher";

const IMPORT_LINE =
  'import { discover, ItemStore, selectFeed, syncFeed } from "@fairmint/cadf/consumer";';

type Runner = (
  module: typeof cadf,
  storage: Pick<Storage, "getItem" | "setItem">,
  log: Pick<Console, "warn" | "table">,
) => Promise<void>;

function compile(source: string): Runner {
  if (!source.includes(IMPORT_LINE)) throw new Error("the snippet's import line changed");
  const body = source.replace(
    IMPORT_LINE,
    "const { discover, ItemStore, selectFeed, syncFeed } = cadf;",
  );
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
    ...args: string[]
  ) => Runner;
  return new AsyncFunction("cadf", "localStorage", "console", body);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the browser snippet", () => {
  it("verifies on a later run the items a transient archive failure left unverified", async () => {
    const pub = fakePublisher();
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
    const warnings: string[] = [];
    const tables: unknown[] = [];
    const log = {
      warn: (message: string) => {
        warnings.push(message);
      },
      table: (rows: unknown) => {
        tables.push(rows);
      },
    };
    const run = compile(browserSnippet(BASE, "example-equity"));

    pub.failPaths.add("/example-equity/archive/2026-12-31");
    await run(cadf, storage, log);
    expect(tables.at(-1)).toEqual([]);
    expect(warnings.some((w) => w.includes("not verified yet"))).toBe(true);

    pub.failPaths.clear();
    warnings.length = 0;
    await run(cadf, storage, log);
    expect(tables.at(-1)).toHaveLength(5);
    expect(warnings).toEqual([]);
    const state = JSON.parse([...saved.values()][0] ?? "null") as {
      store: cadf.ItemStoreState;
    };
    expect(state.store.items.every((i) => i.verified)).toBe(true);
  });
});
