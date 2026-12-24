import { describe, expect, it } from "vitest";
import { LedgerError, type PqsQuery, pqsDeclarationFetcher } from "../src/validate/index.js";

const PARTY = `example-publisher::1220${"ab".repeat(32)}`;
const PKG = "c".repeat(64);
const TEMPLATE = "Cadf.Declaration:CadfDeclaration";
const payload = (feedId: string, history: unknown = null) => ({
  publisher: PARTY,
  observers: [],
  feedId,
  asOf: "2027-01-02T00:00:00Z",
  specVersion: "0.5",
  profiles: ["equity-aggregate/0.1"],
  methodologyHash: "a".repeat(64),
  mode: "Root",
  merkleRoot: "b".repeat(64),
  items: [],
  signingKeyId: "k",
  supersedes: null,
  history,
});
const ctx = { publisher_party: PARTY };

function recording(rows: Record<string, unknown>[]) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const query: PqsQuery = async (sql, params) => {
    calls.push({ sql, params });
    return rows;
  };
  return { calls, fetcher: pqsDeclarationFetcher({ query }) };
}

describe("pqsDeclarationFetcher.fetchDeclaration", () => {
  it("reads an active declaration through lookup_contract", async () => {
    const { calls, fetcher } = recording([
      {
        template_fqn: `cadf-declaration:${TEMPLATE}`,
        creation_package_id: PKG,
        signatories: [PARTY],
        archived_at_offset: null,
        payload: payload("f", { size: "2", root: "d".repeat(64), previous: "00z" }),
      },
    ]);
    const found = await fetcher.fetchDeclaration("00abc", ctx);
    expect(calls[0]?.sql).toContain("lookup_contract($1)");
    expect(calls[0]?.params).toEqual(["00abc"]);
    expect(found).toMatchObject({
      status: "active",
      template_id: `${PKG}:${TEMPLATE}`,
      signatories: [PARTY],
      declaration: { feedId: "f", history: { size: "2", previous: "00z" } },
    });
    // PQS has no record time: the create is not compared, and the result says so.
    expect(found).not.toHaveProperty("created");
    expect(found).toHaveProperty("warnings");
  });

  it("reports an archived declaration, and accepts a payload sent as text", async () => {
    const { fetcher } = recording([
      {
        template_fqn: `cadf-declaration:${TEMPLATE}`,
        creation_package_id: PKG,
        signatories: [PARTY],
        archived_at_offset: 41,
        payload: JSON.stringify(payload("f")),
      },
    ]);
    expect(await fetcher.fetchDeclaration("00abc", ctx)).toMatchObject({
      status: "archived",
      declaration: { feedId: "f" },
    });
  });

  it("answers not_found for an unknown contract and for a contract of another template", async () => {
    expect(await recording([]).fetcher.fetchDeclaration("00abc", ctx)).toEqual({
      status: "not_found",
    });
    const other = recording([
      { template_fqn: "pkg:Other:Thing", creation_package_id: PKG, payload: {} },
    ]);
    expect(await other.fetcher.fetchDeclaration("00abc", ctx)).toEqual({ status: "not_found" });
    for (const fqn of [`other-pkg:${TEMPLATE}`, `cadf-declaration:X${TEMPLATE}`]) {
      const lookalike = recording([
        { template_fqn: fqn, creation_package_id: PKG, payload: payload("f") },
      ]);
      expect(await lookalike.fetcher.fetchDeclaration("00abc", ctx), fqn).toEqual({
        status: "not_found",
      });
    }
  });

  it("fails on a row that is not a PQS contract row, and on a driver error", async () => {
    const bad = recording([{ payload: payload("f") }]);
    await expect(bad.fetcher.fetchDeclaration("00abc", ctx)).rejects.toThrow(LedgerError);
    const row = {
      template_fqn: `cadf-declaration:${TEMPLATE}`,
      creation_package_id: PKG,
      archived_at_offset: null,
      payload: payload("f"),
    };
    await expect(recording([row]).fetcher.fetchDeclaration("00abc", ctx)).rejects.toThrow(
      "no signatories",
    );
    const down = pqsDeclarationFetcher({
      query: async () => {
        throw new Error("connection refused");
      },
    });
    await expect(down.fetchDeclaration("00abc", ctx)).rejects.toThrow("connection refused");
  });
});

describe("pqsDeclarationFetcher.listActiveDeclarations", () => {
  it("lists the feed's active declarations of the publisher through active()", async () => {
    const { calls, fetcher } = recording([
      { contract_id: "00a", creation_package_id: PKG, payload: payload("f") },
    ]);
    const listed = await fetcher.listActiveDeclarations?.({ publisher_party: PARTY, feed_id: "f" });
    expect(calls[0]?.sql).toContain("active($1)");
    expect(calls[0]?.sql).toContain("$3 = any(signatories)");
    expect(calls[0]?.params).toEqual([`cadf-declaration:${TEMPLATE}`, "f", PARTY]);
    expect(listed).toMatchObject([{ contract_id: "00a", template_id: `${PKG}:${TEMPLATE}` }]);
  });
});
