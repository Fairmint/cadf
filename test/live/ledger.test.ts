/** `CantonDeclarationLedger` over `jsonApiLedger`, on a real Canton ledger (`scripts/test-ledger.ts`). */
import { beforeEach, describe, expect, it } from "vitest";
import {
  CantonDeclarationLedger,
  type DeclarationCommand,
  type DeclarationLedgerApi,
  jsonApiLedger,
} from "../../src/canton/index.js";
import {
  CADF_DECLARATION_PACKAGE_ID,
  CADF_DECLARATION_TEMPLATE_ID,
  createArguments,
  isInactiveContractError,
  isReplayError,
} from "../../src/canton/ledger.js";
import type { DeclarationArgs } from "../../src/publisher/index.js";
import {
  disclosureDeclarationFetcher,
  jsonApiDeclarationFetcher,
} from "../../src/validate/index.js";
import { LEDGER_URL, newParty, USER } from "./sandbox.js";

const hash = (digit: string) => digit.repeat(64);

function declaration(overrides: Partial<DeclarationArgs> = {}): DeclarationArgs {
  return {
    feed_id: "stock",
    as_of: "2026-12-02T00:00:00Z",
    observers: [],
    spec_version: "0.5",
    profiles: ["example/0.1"],
    methodology_sha256: hash("a"),
    mode: "root",
    merkle_root: hash("b"),
    items: [],
    signing_key_id: "key",
    revision: "1",
    supersedes: null,
    history: { size: "1", root: hash("c"), previous: null },
    ...overrides,
  };
}

const nextOf = (previous: string, overrides: Partial<DeclarationArgs> = {}) =>
  declaration({
    as_of: "2026-12-03T00:00:00Z",
    merkle_root: hash("d"),
    history: { size: "2", root: hash("e"), previous },
    ...overrides,
  });

describe.skipIf(!LEDGER_URL)("the declarations of a publisher", { timeout: 60_000 }, () => {
  let api: DeclarationLedgerApi;
  let publisher: string;
  let ledger: CantonDeclarationLedger;

  beforeEach(async () => {
    api = jsonApiLedger({ url: LEDGER_URL as string, userId: USER });
    publisher = await newParty("publisher");
    ledger = new CantonDeclarationLedger({ api, publisherParty: publisher });
  });

  it("creates, advances and archives once, however often a command is sent", async () => {
    const first = await ledger.createDeclaration(declaration(), "first");
    expect(first).toMatchObject({
      template_id: `${CADF_DECLARATION_PACKAGE_ID}:Cadf.Declaration:CadfDeclaration`,
      synchronizer_id: expect.stringContaining("::"),
      created_event_blob: expect.stringMatching(/^[A-Za-z0-9+/]+=*$/),
    });
    expect(await ledger.createDeclaration(declaration(), "first")).toEqual(first);

    const next = nextOf(first.contract_id);
    const second = await ledger.advanceDeclaration(first.contract_id, next, "second");
    expect(await ledger.advanceDeclaration(first.contract_id, next, "second")).toEqual(second);
    expect(await ledger.activeDeclarations("stock")).toEqual([
      {
        contract_id: second.contract_id,
        as_of: "2026-12-03T00:00:00Z",
        merkle_root: hash("d"),
        observers: [],
        history: next.history,
      },
    ]);

    await ledger.archiveDeclaration(second.contract_id, "archive");
    await ledger.archiveDeclaration(second.contract_id, "archive");
    expect(await ledger.activeDeclarations("stock")).toEqual([]);
  });

  it("adds and removes observers", async () => {
    const [a, b] = [await newParty("a"), await newParty("b")];
    const { contract_id } = await ledger.createDeclaration(declaration(), "first");
    const added = await ledger.changeObservers(contract_id, declaration(), [a, b], "add");
    const watched = declaration({ observers: [a, b] });
    const removed = await ledger.changeObservers(added.contract_id, watched, [b], "remove");
    expect(await ledger.activeDeclarations("stock")).toMatchObject([
      { contract_id: removed.contract_id, observers: [b] },
    ]);
  });

  it("knows a duplicate command and a consumed declaration by the ledger's answers", async () => {
    const first = await ledger.createDeclaration(declaration(), "first");
    // Straight to the ledger: the client itself finds the declaration and submits nothing.
    const submit = (commandId: string, command: unknown) =>
      api
        .submitAndWaitForTransaction({
          commands: [command as never],
          commandId,
          submissionId: crypto.randomUUID(),
          actAs: [publisher],
          packageIdSelectionPreference: [CADF_DECLARATION_PACKAGE_ID],
          transactionFormat: undefined as never,
        })
        .then(
          () => expect.fail("the ledger took it"),
          (error: unknown) => error,
        );
    const create = {
      CreateCommand: {
        templateId: CADF_DECLARATION_TEMPLATE_ID,
        createArguments: createArguments(publisher, declaration()),
      },
    };
    const duplicate = await submit("first", create);
    expect([isReplayError(duplicate), isInactiveContractError(duplicate)]).toEqual([true, false]);

    await ledger.archiveDeclaration(first.contract_id, "archive");
    const archive = {
      ExerciseCommand: {
        templateId: CADF_DECLARATION_TEMPLATE_ID,
        contractId: first.contract_id,
        choice: "Archive",
        choiceArgument: {},
      },
    };
    const gone = await submit("again", archive);
    expect([isReplayError(gone), isInactiveContractError(gone)]).toEqual([false, true]);
  });

  it("tells the active, the archived and the unknown to a reader and to a disclosure check", async () => {
    const first = await ledger.createDeclaration(declaration(), "first");
    const checker = await newParty("checker");
    const url = LEDGER_URL as string;
    const read = jsonApiDeclarationFetcher({ url });
    const disclosed = disclosureDeclarationFetcher({ url, checker, userId: USER });
    const contextOf = (served: Partial<typeof first> = {}) => ({
      publisher_party: publisher,
      feed_id: "stock",
      declaration: { ...first, ...served } as never,
    });
    const statuses = async (id: string, served?: Partial<typeof first>) => {
      const context = contextOf(served);
      return [
        (await read.fetchDeclaration(id, context)).status,
        (await disclosed.fetchDeclaration(id, context)).status,
      ];
    };
    const { contract_id, created_event_blob: blob } = first;
    expect(await statuses(contract_id)).toEqual(["active", "active"]);
    const bare = { template_id: undefined, synchronizer_id: undefined } as never;
    expect(await statuses(contract_id, bare)).toEqual(["active", "active"]);
    // A synchronizer this participant is not on, as after a reassignment.
    const elsewhere = { synchronizer_id: `elsewhere::1220${hash("f")}` };
    expect(await statuses(contract_id, elsewhere)).toEqual(["active", "active"]);
    const other = await ledger.createDeclaration(declaration({ feed_id: "other" }), "other");
    expect(await statuses(other.contract_id, { created_event_blob: blob })).toEqual([
      "active",
      "rejected",
    ]);
    // The blob with another root in it: it no longer authenticates against the contract id.
    const altered = Buffer.from(blob as string, "base64").toString("latin1");
    const forged = Buffer.from(altered.replace(hash("b"), hash("f")), "latin1").toString("base64");
    expect(await statuses(contract_id, { created_event_blob: forged })).toEqual([
      "active",
      "rejected",
    ]);
    await ledger.archiveDeclaration(contract_id, "archive");
    expect(await statuses(contract_id)).toEqual(["archived", "rejected"]);
    const unknown = `${contract_id.slice(0, -4)}0000`;
    expect(await statuses(unknown)).toEqual(["not_found", "rejected"]);
  });

  it("lists more declarations than the participant answers over HTTP, for a publisher and a reader", async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({
      CreateCommand: {
        templateId: CADF_DECLARATION_TEMPLATE_ID,
        createArguments: createArguments(publisher, declaration({ feed_id: `feed-${i}` })),
      },
    }));
    const submit = (commandId: string, commands: DeclarationCommand[]) =>
      api.submitAndWaitForTransaction({
        commands,
        commandId,
        submissionId: commandId,
        actAs: [publisher],
        packageIdSelectionPreference: [CADF_DECLARATION_PACKAGE_ID],
        transactionFormat: undefined as never,
      });
    const created = (await submit("many", many)) as {
      transaction: { events: { CreatedEvent: { contractId: string } }[] };
    };
    expect(await ledger.activeDeclarations("feed-200")).toHaveLength(1);
    const listed = (feed_id: string) =>
      jsonApiDeclarationFetcher({ url: LEDGER_URL as string }).listActiveDeclarations?.({
        publisher_party: publisher,
        feed_id,
      });
    expect(await listed("feed-200")).toHaveLength(1);
    // Another party's declarations that name this one as observer fill its list, not its feeds.
    const stranger = await newParty("stranger");
    const theirs = createArguments(stranger, declaration({ observers: [publisher] }));
    await api.submitAndWaitForTransaction({
      commands: [
        {
          CreateCommand: { templateId: CADF_DECLARATION_TEMPLATE_ID, createArguments: theirs },
        },
      ],
      commandId: "theirs",
      submissionId: "theirs",
      actAs: [stranger],
      packageIdSelectionPreference: [CADF_DECLARATION_PACKAGE_ID],
      transactionFormat: undefined as never,
    });
    expect(await listed("stock")).toEqual([]);
    // Left active, they would fail every reader of all parties (`CADF_LEDGER_READ_AS=*`) too.
    const archive = { choice: "Archive", choiceArgument: {} } as const;
    const templateId = CADF_DECLARATION_TEMPLATE_ID;
    const gone = created.transaction.events.map(({ CreatedEvent: { contractId } }) => ({
      ExerciseCommand: { templateId, contractId, ...archive },
    }));
    await submit("none", gone);
    expect(await ledger.activeDeclarations("feed-1")).toEqual([]);
  });
});
