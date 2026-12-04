/**
 * The disclosure check (`cadf validate --ledger --disclosure`): any party
 * exercises `CadfDeclaration_Check` with the served blob as a disclosed
 * contract. Runs against a fake Ledger JSON API (no network).
 */
import { describe, expect, it } from "vitest";
import type { ArchiveDeclaration } from "../src/core/types.js";
import {
  CADF_CHECK_CHOICE,
  CADF_DECLARATION_BY_NAME,
  type DeclarationContext,
  disclosureDeclarationFetcher,
  disclosureFetcherFromEnv,
  type LedgerDeclaration,
  LedgerError,
} from "../src/validate/index.js";
import { FakeDisclosureLedger } from "./fixtures/disclosure-ledger.js";
import { must, PARTY, TEMPLATE_ID } from "./fixtures/feed-server.js";

/** Placeholder parties and ids for tests only. */
const CHECKER = `example-checker::1220${"cd".repeat(32)}`;
const SYNCHRONIZER = `example-synchronizer::1220${"ef".repeat(32)}`;
const CID = `00${"11".repeat(32)}`;
const BLOB = "ZXhhbXBsZSBibG9i";

const DECLARATION: LedgerDeclaration = {
  publisher: PARTY,
  observers: [],
  feedId: "example-equity",
  asOf: "2027-01-01T23:59:59Z",
  specVersion: "0.1",
  profiles: ["equity/0.1"],
  methodologyHash: "a".repeat(64),
  mode: "Root",
  merkleRoot: "b".repeat(64),
  items: [],
  signingKeyId: "k",
  supersedes: null,
};

const SERVED: ArchiveDeclaration = {
  contract_id: CID,
  update_id: `1220${"22".repeat(32)}`,
  record_time: "2027-01-02T00:31:00Z",
  mode: "root",
  merkle_root: "b".repeat(64),
  tree_size: "8",
  created_event_blob: BLOB,
  template_id: TEMPLATE_ID,
  synchronizer_id: SYNCHRONIZER,
  supersedes: null,
};

function setup(): { ledger: FakeDisclosureLedger; ctx: DeclarationContext } {
  const ledger = new FakeDisclosureLedger();
  ledger.hosted.add(CHECKER);
  ledger.contracts.set(CID, {
    blob: BLOB,
    templateId: TEMPLATE_ID,
    synchronizerId: SYNCHRONIZER,
    active: true,
    declaration: DECLARATION,
  });
  return { ledger, ctx: { publisher_party: PARTY, declaration: { ...SERVED } } };
}

function fetcher(ledger: FakeDisclosureLedger) {
  return disclosureDeclarationFetcher({
    url: "http://ledger.invalid/",
    checker: CHECKER,
    token: async () => "t0k",
    fetchImpl: ledger.fetch,
    commandId: () => "cadf-check-test",
  });
}

describe("disclosure declaration fetcher", () => {
  it("exercises the check with the served blob, template and synchronizer on the disclosed contract, and returns the facts", async () => {
    const { ledger, ctx } = setup();
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup).toEqual({
      status: "active",
      template_id: TEMPLATE_ID,
      declaration: DECLARATION,
    });
    const seen = must(ledger.seen[0]);
    expect(seen.url).toBe("http://ledger.invalid/v2/commands/submit-and-wait-for-transaction");
    expect(seen.auth).toBe("Bearer t0k");
    expect(seen.body.commands).toEqual({
      commands: [
        {
          ExerciseCommand: {
            templateId: CADF_DECLARATION_BY_NAME,
            contractId: CID,
            choice: CADF_CHECK_CHOICE,
            choiceArgument: { checker: CHECKER },
          },
        },
      ],
      commandId: "cadf-check-test",
      actAs: [CHECKER],
      disclosedContracts: [
        {
          contractId: CID,
          createdEventBlob: BLOB,
          templateId: TEMPLATE_ID,
          synchronizerId: SYNCHRONIZER,
        },
      ],
    });
    // The served synchronizer is the creation one: never the command's, so routing can follow a reassignment.
    expect(seen.body.commands.synchronizerId).toBeUndefined();
    // The nonconsuming exercise is visible only in the ledger-effects shape.
    expect(seen.body.transactionFormat.transactionShape).toBe("TRANSACTION_SHAPE_LEDGER_EFFECTS");
    expect(Object.keys(seen.body.transactionFormat.eventFormat.filtersByParty)).toEqual([CHECKER]);
  });

  it("checks a declaration the archive serves without template or synchronizer id", async () => {
    const { ledger, ctx } = setup();
    const { template_id: _t, synchronizer_id: _s, ...older } = SERVED;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, { ...ctx, declaration: older });
    expect(lookup).toEqual({ status: "active", template_id: null, declaration: DECLARATION });
    const body = must(ledger.seen[0]).body;
    expect(body.commands.disclosedContracts).toEqual([{ contractId: CID, createdEventBlob: BLOB }]);
    expect(body.commands.synchronizerId).toBeUndefined();
  });

  it("sends the participant user when configured", async () => {
    const { ledger, ctx } = setup();
    const f = disclosureDeclarationFetcher({
      url: "http://ledger.invalid",
      checker: CHECKER,
      userId: "example-user",
      fetchImpl: ledger.fetch,
    });
    expect((await f.fetchDeclaration(CID, ctx)).status).toBe("active");
    const seen = must(ledger.seen[0]);
    expect(seen.body.commands.userId).toBe("example-user");
    expect(seen.auth).toBeNull();
    expect(seen.body.commands.commandId).toMatch(/^cadf-check-[0-9a-f-]{36}$/);
  });

  it("reports an archived declaration as rejected", async () => {
    const { ledger, ctx } = setup();
    must(ledger.contracts.get(CID)).active = false;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup.status).toBe("rejected");
    if (lookup.status === "rejected")
      expect(lookup.reason).toMatch(/LOCAL_VERDICT_INACTIVE_CONTRACTS/);
  });

  it("reports a forged or altered blob and a wrong template id as rejected", async () => {
    for (const [declaration, code] of [
      [
        { ...SERVED, created_event_blob: "YWx0ZXJlZA==" },
        "DISCLOSED_CONTRACT_AUTHENTICATION_FAILED",
      ],
      [
        { ...SERVED, template_id: `${"0".repeat(64)}:Cadf.Declaration:CadfDeclaration` },
        "INVALID_DISCLOSED_CONTRACT",
      ],
    ] as const) {
      const { ledger, ctx } = setup();
      const lookup = await fetcher(ledger).fetchDeclaration(CID, { ...ctx, declaration });
      expect(lookup.status).toBe("rejected");
      if (lookup.status === "rejected") expect(lookup.reason).toContain(code);
    }
  });

  it("retries once without a stale served synchronizer, and warns when that passes", async () => {
    const { ledger, ctx } = setup();
    // The declaration was reassigned after its create: the served synchronizer is stale.
    must(ledger.contracts.get(CID)).synchronizerId =
      `example-synchronizer-2::1220${"ab".repeat(32)}`;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup.status).toBe("active");
    if (lookup.status === "active") {
      expect(lookup.declaration).toEqual(DECLARATION);
      expect(lookup.warnings).toEqual([
        expect.stringMatching(
          /DISCLOSED_CONTRACTS_SYNCHRONIZER_ID_MISMATCH.*not on example-synchronizer::/,
        ),
      ]);
    }
    expect(ledger.seen.map((s) => s.body.commands.disclosedContracts?.[0]?.synchronizerId)).toEqual(
      [SYNCHRONIZER, undefined],
    );
  });

  it("still reports an archived declaration as rejected after the retry without the synchronizer", async () => {
    const { ledger, ctx } = setup();
    must(ledger.contracts.get(CID)).active = false;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup.status).toBe("rejected");
    expect(ledger.seen.length).toBe(2);
  });

  it("reports a publisher that has not vetted the check choice as uncheckable, not a setup error", async () => {
    const { ledger, ctx } = setup();
    ledger.failWith = { status: 400, body: { code: "PACKAGE_NOT_VETTED_BY_RECIPIENTS" } };
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup.status).toBe("uncheckable");
    if (lookup.status === "uncheckable") {
      expect(lookup.reason).toMatch(/only the publisher can change/);
      expect(lookup.reason).toContain("PACKAGE_NOT_VETTED_BY_RECIPIENTS");
    }
  });

  it("needs the served declaration in the context", async () => {
    const { ledger } = setup();
    await expect(fetcher(ledger).fetchDeclaration(CID, { publisher_party: PARTY })).rejects.toThrow(
      /DeclarationContext.declaration/,
    );
    expect(ledger.seen).toEqual([]);
  });

  it("reports an unknown contract as rejected", async () => {
    const { ledger, ctx } = setup();
    const other = `00${"33".repeat(32)}`;
    const lookup = await fetcher(ledger).fetchDeclaration(other, ctx);
    expect(lookup.status).toBe("rejected");
  });

  it("cannot disclose a declaration whose blob is not served, and asks the ledger nothing", async () => {
    const { ledger, ctx } = setup();
    const lookup = await fetcher(ledger).fetchDeclaration(CID, {
      ...ctx,
      declaration: { ...SERVED, created_event_blob: null },
    });
    expect(lookup.status).toBe("rejected");
    expect(ledger.seen).toEqual([]);
  });

  it("throws on a setup failure: an unhosted checker, a missing package, a server error", async () => {
    const { ledger, ctx } = setup();
    ledger.hosted.clear();
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(LedgerError);
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(/PERMISSION_DENIED/);
    ledger.hosted.add(CHECKER);
    ledger.failWith = { status: 400, body: { code: "PACKAGE_SELECTION_FAILED" } };
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(
      /PACKAGE_SELECTION_FAILED/,
    );
    ledger.failWith = { status: 503, body: { code: "UNAVAILABLE" } };
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(/HTTP 503/);
  });

  it("refuses a transaction without exactly one check exercise", async () => {
    const { ctx } = setup();
    const f = disclosureDeclarationFetcher({
      url: "http://ledger.invalid",
      checker: CHECKER,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ transaction: { events: [] } }), {
          status: 200,
        })) as typeof fetch,
    });
    await expect(f.fetchDeclaration(CID, ctx)).rejects.toThrow(/expected 1/);
  });

  it("builds from the environment and needs the checking party", () => {
    expect(() => disclosureFetcherFromEnv({})).toThrow(/CADF_LEDGER_JSON_API_URL/);
    expect(() =>
      disclosureFetcherFromEnv({ CADF_LEDGER_JSON_API_URL: "http://ledger.invalid" }),
    ).toThrow(/CADF_LEDGER_ACT_AS/);
    expect(
      disclosureFetcherFromEnv({
        CADF_LEDGER_JSON_API_URL: "http://ledger.invalid",
        CADF_LEDGER_ACT_AS: CHECKER,
        CADF_LEDGER_TOKEN: "t0k",
      }),
    ).toHaveProperty("fetchDeclaration");
  });
});
