import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryArchive, MemoryStore, type Store } from "../../src/publisher/index.js";
import { FileArchive, FileStore } from "../../src/service/file-adapters.js";
import { archiveContract, type ContractCase, storeContract } from "../../src/testing/index.js";
import { storeWith } from "../helpers/delegate.js";

const root = mkdtempSync(join(tmpdir(), "cadf-contracts-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = () => mkdtempSync(join(root, "case-"));

const SUITES: Record<string, ContractCase[]> = {
  MemoryStore: storeContract(() => new MemoryStore()),
  FileStore: storeContract(() => new FileStore(dir())),
  MemoryArchive: archiveContract(() => new MemoryArchive()),
  FileArchive: archiveContract(() => new FileArchive(dir())),
};

describe.each(Object.entries(SUITES))("%s passes its contract", (_name, cases) => {
  it.each(cases.map((c) => [c.name, c] as const))("%s", (_case, { run }) => run());
});

describe("a broken adapter fails its contract", () => {
  const failures = async (cases: ContractCase[]): Promise<string[]> => {
    const out: string[] = [];
    for (const c of cases) await c.run().catch(() => out.push(c.name));
    return out;
  };

  /** `MemoryStore` with one method broken. */
  const broken = (override: (inner: MemoryStore) => Partial<Store>) =>
    failures(
      storeContract(() => {
        const inner = new MemoryStore();
        return storeWith(inner, override(inner));
      }),
    );

  it.each<[string, (inner: MemoryStore) => Partial<Store>, string]>([
    [
      "saves over a saved step",
      (inner) => ({
        saveStep: (k, s, o) => inner.saveStep(k, s, o).catch(() => {}),
      }),
      "store: saves a step again when it is the same, and refuses another",
    ],
    [
      "drops the members of a log step it does not know",
      (inner) => ({
        saveStep: (k, s, o) => {
          const { mode: _m, ...rest } = o as { mode?: unknown };
          return inner.saveStep(k, s, (s === "log" ? rest : o) as typeof o);
        },
      }),
      "store: returns every step exactly as saved",
    ],
    [
      "appends wherever it is asked to",
      (inner) => ({
        appendLog: async (f, _from, keys) =>
          inner.appendLog(f, (await inner.loadLog(f)).length, keys),
      }),
      "store: appends to the log at its end only",
    ],
    [
      "counts the date asked for",
      (inner) => ({
        loadPreviousRelease: (f, m, d) => inner.loadPreviousRelease(f, m, `${d}~`),
      }),
      "store: finds the latest release before a date",
    ],
    [
      "accepts any observer change",
      (inner) => ({
        saveObserverChange: (f, i, r, c) => inner.saveObserverChange(f, i, r, c).catch(() => {}),
      }),
      "store: records an observer change of the newest declaration only",
    ],
  ])("a store that %s", async (_name, override, expected) => {
    expect(await broken(override)).toContain(expected);
  });

  it("an archive that overwrites", async () => {
    const cases = archiveContract(() => ({ put: async () => ({ versionId: "v" }) }));
    expect(await failures(cases)).toContain("archive: refuses other bytes under a key it holds");
  });
});
