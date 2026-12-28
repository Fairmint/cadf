/**
 * The disclosure check (`cadf validate --ledger --disclosure`) against a fake
 * Ledger JSON API: any party exercises `CadfDeclaration_Check` with the served
 * blob as a disclosed contract.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disclosureFetcherFromEnv } from "../src/cli-env.js";
import type { ArchiveDeclaration } from "../src/core/types.js";
import {
  CADF_CHECK_CHOICE,
  CADF_CHECK_PACKAGE_ID,
  CADF_CHECK_PACKAGES,
  type DeclarationContext,
  disclosureDeclarationFetcher,
  type LedgerDeclaration,
  LedgerError,
} from "../src/validate/index.js";
import { ledgerErrorCode } from "../src/validate/ledger-errors.js";
import { cadfCheckTemplateId } from "../src/validate/packages.js";
import { FakeDisclosureLedger } from "./fixtures/disclosure-ledger.js";
import { must, PARTY, TEMPLATE_ID } from "./fixtures/feed-server.js";

const BY_NAME = "#cadf-declaration:Cadf.Declaration:CadfDeclaration";

/** Placeholder parties and ids for tests only. */
const CHECKER = `example-checker::1220${"cd".repeat(32)}`;
const SYNCHRONIZER = `example-synchronizer::1220${"ef".repeat(32)}`;
const CID = `00${"11".repeat(32)}`;
const BLOB = "ZXhhbXBsZSBibG9i";
/** The template whose choice the check runs: cadf-declaration 0.6.0, by package id. */
const CHECK_TEMPLATE =
  "b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f:Cadf.Declaration:CadfDeclaration";

const DECLARATION: LedgerDeclaration = {
  publisher: PARTY,
  observers: [],
  feedId: "example-equity",
  asOf: "2027-01-02T00:00:00Z",
  specVersion: "0.6",
  profiles: ["equity-aggregate/0.1"],
  methodologyHash: "a".repeat(64),
  mode: "Root",
  merkleRoot: "b".repeat(64),
  items: [],
  signingKeyId: "k",
  revision: "1",
  supersedes: null,
  history: null,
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
  log_index: "0",
  history: { size: "1", root: "c".repeat(64), previous: null },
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
      signatories: null,
      declaration: DECLARATION,
    });
    const seen = must(ledger.seen[0]);
    expect(seen.url).toBe("http://ledger.invalid/v2/commands/submit-and-wait-for-transaction");
    expect(seen.auth).toBe("Bearer t0k");
    expect(seen.body.commands).toEqual({
      commands: [
        {
          ExerciseCommand: {
            // By package name, pinned by the package preference: the package-id form is deprecated.
            templateId: BY_NAME,
            contractId: CID,
            choice: CADF_CHECK_CHOICE,
            choiceArgument: { checker: CHECKER },
          },
        },
      ],
      commandId: "cadf-check-test",
      actAs: [CHECKER],
      packageIdSelectionPreference: [CADF_CHECK_PACKAGE_ID],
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

  it("pins the exercise to a released check package, not the package name or the creation package", () => {
    expect(CADF_CHECK_PACKAGE_ID).toBe(
      "b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f",
    );
    expect(cadfCheckTemplateId(CADF_CHECK_PACKAGE_ID)).toBe(CHECK_TEMPLATE);
    expect(CADF_CHECK_PACKAGES.at(-1)?.package_id).toBe(CADF_CHECK_PACKAGE_ID);
    expect(() =>
      disclosureDeclarationFetcher({
        url: "http://ledger.invalid",
        checker: CHECKER,
        checkPackageId: "9".repeat(64),
      }),
    ).toThrow(/not a released cadf-declaration package with CadfDeclaration_Check/);
  });

  it("still exercises the pinned package when the served template id names a package it does not know", async () => {
    const { ledger, ctx } = setup();
    // A declaration created under a package that is not a release (a custom build).
    const unknown = `${"9".repeat(64)}:Cadf.Declaration:CadfDeclaration`;
    must(ledger.contracts.get(CID)).templateId = unknown;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, {
      ...ctx,
      declaration: { ...SERVED, template_id: unknown },
    });
    // The fetcher reports the creation package; the validator fails it against discovery.
    expect(lookup).toEqual({
      status: "active",
      template_id: unknown,
      signatories: null,
      declaration: DECLARATION,
    });
    const body = must(ledger.seen[0]).body;
    expect(body.commands.commands[0]?.ExerciseCommand?.templateId).toBe(BY_NAME);
    expect(body.commands.packageIdSelectionPreference).toEqual([CADF_CHECK_PACKAGE_ID]);
    expect(body.commands.disclosedContracts?.[0]?.templateId).toBe(unknown);
  });

  it("refuses a result the ledger reports under another package than the pinned one", async () => {
    const { ledger, ctx } = setup();
    ledger.reportTemplateId = `${"8".repeat(64)}:Cadf.Declaration:CadfDeclaration`;
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(
      /ran under template 8{64}:.*not the pinned b5cf3630/,
    );
  });

  it("refuses a result from a participant that ignores the package preference", async () => {
    const { ledger, ctx } = setup();
    // A later or custom upgrade every participant vets, selected instead of the pinned package.
    const custom = "7".repeat(64);
    ledger.vetted.add(custom);
    ledger.selectInstead = custom;
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(
      /ran under template 7{64}:.*not the pinned b5cf3630/,
    );
  });

  it("checks a declaration the archive serves without template or synchronizer id", async () => {
    const { ledger, ctx } = setup();
    const { template_id: _t, synchronizer_id: _s, ...older } = SERVED;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, { ...ctx, declaration: older });
    expect(lookup).toEqual({
      status: "active",
      template_id: null,
      signatories: null,
      declaration: DECLARATION,
    });
    const body = must(ledger.seen[0]).body;
    expect(body.commands.disclosedContracts).toEqual([
      { contractId: CID, createdEventBlob: BLOB, synchronizerId: "" },
    ]);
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

  it("without fetchImpl, calls the platform fetch as a method of globalThis on each request", async () => {
    const { ledger, ctx } = setup();
    const original = globalThis.fetch;
    // A browser's fetch throws "Illegal invocation" when called detached.
    const strict = function (this: unknown, input: string | URL | Request, init?: RequestInit) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return ledger.fetch(input, init);
    } as typeof fetch;
    // Installed after the fetcher is built: the lookup must happen per request.
    const f = disclosureDeclarationFetcher({ url: "http://ledger.invalid", checker: CHECKER });
    globalThis.fetch = strict;
    try {
      expect((await f.fetchDeclaration(CID, ctx)).status).toBe("active");
    } finally {
      globalThis.fetch = original;
    }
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

  it("reports a blob the ledger refuses as rejected, in the words of a Canton 3.4 participant", async () => {
    const invalid = "The submitted request has invalid arguments:";
    const refusals = [
      [
        "INVALID_ARGUMENT",
        `${invalid} Mismatch between DisclosedContract.contract_id (00aa) and contract_id from decoded DisclosedContract.created_event_blob (00bb)`,
      ],
      [
        "INVALID_ARGUMENT",
        `${invalid} Unable to decode disclosed contract event payload: DecodeError(Unsupported serialization version '2/1')`,
      ],
      [
        "INTERPRETATION_UPGRADE_ERROR_AUTHENTICATION_FAILED",
        "INTERPRETATION_UPGRADE_ERROR_AUTHENTICATION_FAILED(8,2cfb429b): Interpretation error: failed to authenticate contract",
      ],
      [
        "INTERPRETATION_UPGRADE_ERROR_TRANSLATION_FAILED",
        "INTERPRETATION_UPGRADE_ERROR_TRANSLATION_FAILED(8,9f0c11aa): Interpretation error: Error: Translation of contract failed",
      ],
      [
        "INTERPRETATION_UPGRADE_ERROR_VALIDATION_FAILED",
        "INTERPRETATION_UPGRADE_ERROR_VALIDATION_FAILED(8,f88798ef): Interpretation error: Validation fails when trying to upgrade the contract",
      ],
      ["DAML_FAILURE", "Interpretation error: Error: User failure: Template precondition violated"],
    ] as const;
    for (const [code, cause] of refusals) {
      const { ledger, ctx } = setup();
      ledger.failWith = { status: 400, body: { code, cause } };
      const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
      expect(lookup).toMatchObject({
        status: "rejected",
        reason: expect.stringContaining(`(${code})`),
      });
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
      [SYNCHRONIZER, ""],
    );
  });

  it("retries the same way when its participant is not on the served synchronizer", async () => {
    const { ledger, ctx } = setup();
    const moved = `example-synchronizer-2::1220${"ab".repeat(32)}`;
    must(ledger.contracts.get(CID)).synchronizerId = moved;
    ledger.unconnected = SYNCHRONIZER;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup).toMatchObject({
      status: "active",
      warnings: [expect.stringMatching(/INVALID_PRESCRIBED_SYNCHRONIZER_ID.*passed without it/)],
    });
    expect(ledger.seen).toHaveLength(2);
  });

  it("still reports an archived declaration as rejected after the retry without the synchronizer", async () => {
    const { ledger, ctx } = setup();
    must(ledger.contracts.get(CID)).active = false;
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup.status).toBe("rejected");
    expect(ledger.seen.length).toBe(2);
  });

  it("reports a publisher that has not vetted the check package as uncheckable, from Canton's routing refusal", async () => {
    // Routing checks vetting before submission: with the served synchronizer the refusal is
    // INVALID_PRESCRIBED_SYNCHRONIZER_ID, without it NO_SYNCHRONIZER_FOR_SUBMISSION.
    for (const [served, code] of [
      [SERVED, "INVALID_PRESCRIBED_SYNCHRONIZER_ID"],
      [(({ synchronizer_id: _s, ...rest }) => rest)(SERVED), "NO_SYNCHRONIZER_FOR_SUBMISSION"],
    ] as const) {
      const { ledger, ctx } = setup();
      ledger.vetted.clear();
      const lookup = await fetcher(ledger).fetchDeclaration(CID, { ...ctx, declaration: served });
      expect(lookup.status).toBe("uncheckable");
      if (lookup.status === "uncheckable") {
        expect(lookup.reason).toMatch(/only its operator can change/);
        expect(lookup.reason).toContain("cadf-declaration 0.6.0 (b5cf3630");
        expect(lookup.reason).toContain(`(${code})`);
      }
      // Not a stale synchronizer: no retry.
      expect(ledger.seen.length).toBe(1);
    }
  });

  it("reports PACKAGE_NOT_VETTED_BY_RECIPIENTS (a vetting change in flight) as uncheckable", async () => {
    const { ledger, ctx } = setup();
    ledger.failWith = { status: 400, body: { code: "PACKAGE_NOT_VETTED_BY_RECIPIENTS" } };
    const lookup = await fetcher(ledger).fetchDeclaration(CID, ctx);
    expect(lookup.status).toBe("uncheckable");
    if (lookup.status === "uncheckable") {
      expect(lookup.reason).toContain("(PACKAGE_NOT_VETTED_BY_RECIPIENTS)");
    }
  });

  describe("while another transaction holds the declaration", () => {
    const locked = { status: 409, body: { code: "LOCAL_VERDICT_LOCKED_CONTRACTS" } };
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("checks again, and passes once it is free", async () => {
      const { ledger, ctx } = setup();
      ledger.failWith = locked;
      const lookup = fetcher(ledger).fetchDeclaration(CID, ctx);
      await vi.advanceTimersByTimeAsync(500);
      ledger.failWith = null;
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await lookup).status).toBe("active");
      expect(ledger.seen).toHaveLength(2);
    });

    it("reports it archived when that transaction advanced it", async () => {
      const { ledger, ctx } = setup();
      ledger.failWith = locked;
      const lookup = fetcher(ledger).fetchDeclaration(CID, ctx);
      await vi.advanceTimersByTimeAsync(500);
      ledger.failWith = null;
      must(ledger.contracts.get(CID)).active = false;
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await lookup).status).toBe("rejected");
    });

    it("is uncheckable, not failed, when it stays held", async () => {
      const { ledger, ctx } = setup();
      ledger.failWith = locked;
      const lookup = fetcher(ledger).fetchDeclaration(CID, ctx);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await lookup).toMatchObject({
        status: "uncheckable",
        reason: expect.stringContaining("LOCAL_VERDICT_LOCKED_CONTRACTS"),
      });
      expect(ledger.seen).toHaveLength(4);
    });

    it("stops waiting when the caller aborts", async () => {
      const { ledger, ctx } = setup();
      ledger.failWith = locked;
      const stop = new AbortController();
      const lookup = fetcher(ledger).fetchDeclaration(CID, { ...ctx, signal: stop.signal });
      const refused = expect(lookup).rejects.toThrow("stopped");
      await vi.advanceTimersByTimeAsync(500);
      stop.abort(new Error("stopped"));
      await refused;
      expect(ledger.seen).toHaveLength(1);
    });
  });

  it("names the party whose participant has not vetted the check package, when the ledger does", async () => {
    // Canton 3.4's answers, its party ids shortened as it shortens them.
    const none =
      "No synchronizer satisfies the vetting requirements. Discarded synchronizers: List((s,";
    const other =
      "PACKAGE_SELECTION_FAILED(9,8e385d33): No synchronizers satisfy the topology requirements for the submitted command: Discarded synchronizers: \n\tlocal::1220de42b55c...::34-0: Failed to select package-id for package-name 'cadf-declaration' appearing in a command root node due to: ";
    const cases = [
      [
        // Another participant than the checker's own: 3.4.11 and 3.7.7.
        `${other}No package with package-name 'cadf-declaration' is consistently vetted by all hosting participants of party publisher::1220b13b59e6....`,
        "the participant of publisher::1220b13b59e6.... has not vetted",
      ],
      [
        `${other}No vetted package candidate satisfies the package-id filter 'Commands.package_id_selection_preference'`,
        "a participant of the check (the publisher's or your own) has not vetted",
      ],
      [
        `${none}No package with package-name 'cadf-declaration' is consistently vetted by all hosting participants of party checker::1220ab....))`,
        "the participant of checker::1220ab.... has not vetted",
      ],
      [
        `JSON_API_PACKAGE_SELECTION_FAILED(9,186a17d1): ${none}No vetted package candidate satisfies the package-id filter))`,
        "a participant of the check (the publisher's or your own) has not vetted",
      ],
    ] as const;
    for (const code of ["JSON_API_PACKAGE_SELECTION_FAILED", "PACKAGE_SELECTION_FAILED"])
      for (const [cause, reason] of cases) {
        const { ledger, ctx } = setup();
        ledger.failWith = { status: 400, body: { code, cause } };
        expect(await fetcher(ledger).fetchDeclaration(CID, ctx)).toMatchObject({
          status: "uncheckable",
          reason: expect.stringContaining(reason),
        });
      }
    // The same code for any other reason is a failed lookup.
    const { ledger, ctx } = setup();
    ledger.failWith = {
      status: 400,
      body: { code: "PACKAGE_SELECTION_FAILED", cause: "Package-name is unknown" },
    };
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(LedgerError);
    // The same message for another reason.
    ledger.failWith.body = {
      code: "PACKAGE_SELECTION_FAILED",
      cause: `${other}not connected`,
    };
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(LedgerError);
  });

  it("throws on other routing refusals, and on an unknown-package reason anywhere but the cause's start", async () => {
    const bodies = [
      {
        code: "INVALID_PRESCRIBED_SYNCHRONIZER_ID",
        cause: `Cannot submit transaction to prescribed synchronizer \`${SYNCHRONIZER}\` because: Synchronizer is not connected`,
      },
      {
        code: "NO_SYNCHRONIZER_FOR_SUBMISSION",
        cause: `No valid synchronizer for submission found. Discarded synchronizers: ${SYNCHRONIZER}: not connected`,
        context: { reason: "Some packages are not known to all informees" },
      },
      {
        code: "INVALID_ARGUMENT",
        cause: `Cannot submit transaction to prescribed synchronizer \`${SYNCHRONIZER}\` because: Some packages are not known to all informees`,
      },
      {
        code: "INVALID_PRESCRIBED_SYNCHRONIZER_ID",
        cause: "upstream: Some packages are not known to all informees",
      },
    ];
    for (const body of bodies) {
      const { ledger, ctx } = setup();
      ledger.failWith = { status: 400, body };
      await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(LedgerError);
    }
    // A Canton error id before the message is read past.
    const { ledger, ctx } = setup();
    ledger.failWith = {
      status: 400,
      body: {
        code: "NO_SYNCHRONIZER_FOR_SUBMISSION",
        cause: `NO_SYNCHRONIZER_FOR_SUBMISSION(9,ab12): No valid synchronizer for submission found. Discarded synchronizers: ${SYNCHRONIZER}: Some packages are not known to all informees on synchronizer ${SYNCHRONIZER}`,
      },
    };
    expect((await fetcher(ledger).fetchDeclaration(CID, ctx)).status).toBe("uncheckable");
  });

  it("classifies a refusal by its structured code, never by text the body echoes", async () => {
    const echoes = [
      // An INVALID_ARGUMENT whose cause and context echo the codes: a failed lookup.
      {
        code: "INVALID_ARGUMENT",
        cause: "synchronizer PACKAGE_NOT_VETTED_BY_RECIPIENTS::1220ab is not known",
        context: { synchronizerId: "PACKAGE_NOT_VETTED_BY_RECIPIENTS::1220ab" },
      },
      {
        code: "INVALID_ARGUMENT",
        cause: "LOCAL_VERDICT_INACTIVE_CONTRACTS and CONTRACT_NOT_FOUND",
        context: { commandId: "CONTRACT_NOT_FOUND(11,ab)" },
      },
      {
        code: "INVALID_ARGUMENT",
        cause: "No party Mismatch between DisclosedContract.contract_id::1220ab",
      },
      // No structured code: a code in the middle of the cause is not an error id.
      { cause: "upstream said PACKAGE_NOT_VETTED_BY_RECIPIENTS(9,ab): retry" },
      { cause: "upstream said CONTRACT_NOT_FOUND(11,ab): retry" },
    ];
    for (const body of echoes) {
      const { ledger, ctx } = setup();
      ledger.failWith = { status: 400, body };
      await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(LedgerError);
    }
    const { ledger, ctx } = setup();
    ledger.failWith = { status: 400, body: echoes[0] ?? {} };
    await expect(fetcher(ledger).fetchDeclaration(CID, ctx)).rejects.toThrow(
      /HTTP 400 \(INVALID_ARGUMENT\)/,
    );
  });

  it("reads a Canton error id at the start of the cause when the body has no code", async () => {
    for (const [cause, status] of [
      ["PACKAGE_NOT_VETTED_BY_RECIPIENTS(9,0a1b2c3d): not vetted", "uncheckable"],
      ["LOCAL_VERDICT_INACTIVE_CONTRACTS(5,0a1b2c3d): inactive", "rejected"],
    ] as const) {
      const { ledger, ctx } = setup();
      ledger.failWith = { status: 409, body: { cause } };
      expect((await fetcher(ledger).fetchDeclaration(CID, ctx)).status).toBe(status);
    }
  });

  it("reads the error code of a Ledger JSON API error", () => {
    expect(ledgerErrorCode(JSON.stringify({ code: "CONTRACT_NOT_FOUND", cause: "x" }))).toBe(
      "CONTRACT_NOT_FOUND",
    );
    expect(ledgerErrorCode(JSON.stringify({ code: "CONTRACT_NOT_FOUND(11,ab): gone" }))).toBe(
      "CONTRACT_NOT_FOUND",
    );
    // The structured code decides, even when the cause starts with another id.
    expect(
      ledgerErrorCode(
        JSON.stringify({ code: "INVALID_ARGUMENT", cause: "CONTRACT_NOT_FOUND(11,ab): x" }),
      ),
    ).toBe("INVALID_ARGUMENT");
    expect(ledgerErrorCode("CONTRACT_NOT_FOUND(11,ab): gone")).toBe("CONTRACT_NOT_FOUND");
    expect(ledgerErrorCode("proxy error: CONTRACT_NOT_FOUND(11,ab)")).toBeNull();
    expect(
      ledgerErrorCode(JSON.stringify({ message: "PACKAGE_NOT_VETTED_BY_RECIPIENTS" })),
    ).toBeNull();
    expect(ledgerErrorCode(JSON.stringify(["CONTRACT_NOT_FOUND"]))).toBeNull();
  });

  it("does not read a plain-text body that only mentions a code", async () => {
    const { ctx } = setup();
    for (const [text, expected] of [
      ["gateway: PACKAGE_NOT_VETTED_BY_RECIPIENTS", "throws"],
      ["CONTRACT_NOT_FOUND(11,ab): contract unknown", "rejected"],
    ] as const) {
      const f = disclosureDeclarationFetcher({
        url: "http://ledger.invalid",
        checker: CHECKER,
        fetchImpl: (async () => new Response(text, { status: 502 })) as typeof fetch,
      });
      if (expected === "throws") {
        await expect(f.fetchDeclaration(CID, ctx)).rejects.toThrow(/HTTP 502 for/);
      } else {
        expect((await f.fetchDeclaration(CID, ctx)).status).toBe("rejected");
      }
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
