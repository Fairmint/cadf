/**
 * A feed with a history log, as a consumer reads it: the log rebuilt and
 * recorded, past snapshots checked through it, the head confirmed on the
 * ledger, and a rebuilt history caught by the heads recorded before.
 */
import { describe, expect, it } from "vitest";
import {
  discover,
  followFeed,
  ItemStore,
  type JsonObject,
  type RecordedHead,
  selectFeed,
  syncFeed,
  verifyLog,
} from "../../src/consumer/index.js";
import { logRoot } from "../../src/core/log.js";
import type { LogDocument } from "../../src/core/types.js";
import type { DeclarationFetcher, DeclarationLookup } from "../../src/validate/ledger.js";
import { BASE, copy, fakePublisher } from "./publisher.js";

async function setup() {
  const publisher = fakePublisher();
  const discovery = await discover(BASE, { fetch: publisher.fetch });
  return { publisher, discovery, feed: selectFeed(discovery) };
}

function exampleLog(publisher: ReturnType<typeof fakePublisher>): LogDocument {
  return publisher.model.log as unknown as LogDocument;
}

/** The example head as an active declaration on the ledger. */
function activeHead(
  log: LogDocument,
  changes: Partial<LogDocument["head"]> = {},
): DeclarationLookup {
  const head = { ...log.head, ...changes };
  return {
    status: "active",
    template_id: head.template_id ?? null,
    declaration: {
      publisher: log.publisher.party_id,
      observers: [],
      feedId: log.feed_id,
      asOf: "2026-12-31T23:59:59Z",
      specVersion: "0.2",
      profiles: ["equity/0.1"],
      methodologyHash: "",
      mode: "Root",
      merkleRoot: head.merkle_root,
      items: [],
      signingKeyId: "",
      supersedes: null,
      history: head.history,
    },
  };
}

function ledgerAnswering(lookup: DeclarationLookup): DeclarationFetcher & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async fetchDeclaration(contractId) {
      asked.push(contractId);
      return lookup;
    },
  };
}

/** A log of the same size whose first entry names another root, with its own head root. */
function rebuiltLog(log: LogDocument): JsonObject {
  const doc = copy(log as unknown as JsonObject) as unknown as LogDocument;
  const first = doc.entries[0];
  if (!first) throw new Error("no entries");
  first.merkle_root = "11".repeat(32);
  doc.head.history.root = logRoot(
    doc.entries.map((e) => ({
      feedId: doc.feed_id,
      asOf: e.as_of,
      revision: e.revision,
      merkleRoot: e.merkle_root,
    })),
  );
  return doc as unknown as JsonObject;
}

describe("a feed with a log", () => {
  it("verifies every item through the log and records the head", async () => {
    const { publisher, discovery, feed } = await setup();
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    expect(result.items.every((i) => i.ok)).toBe(true);
    expect(result.log?.ok).toBe(true);
    const head = exampleLog(publisher).head;
    expect(result.heads).toEqual([
      expect.objectContaining({
        feed_id: "example-equity",
        size: head.history.size,
        root: head.history.root,
        contract_id: head.contract_id,
      }),
    ]);
  });

  it("holds every item pending when the log does not extend a recorded head", async () => {
    const { publisher, discovery, feed } = await setup();
    const recorded: RecordedHead = {
      feed_id: "example-equity",
      size: "1",
      root: "22".repeat(32),
      contract_id: "00old",
      seen_at: "2027-01-01T00:00:00Z",
    };
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      heads: [recorded],
    });
    expect(result.items.every((i) => i.status === "pending")).toBe(true);
    expect(result.items[0]?.problems).toContainEqual(
      expect.stringMatching(/^archive: log: the publisher rebuilt its history/),
    );
    // The rebuilt log's head is not recorded: the earlier head stays the evidence.
    expect(result.heads).toEqual([recorded]);
  });

  it("fails a snapshot whose log proof does not fold to the head", async () => {
    const { publisher, discovery, feed } = await setup();
    const archive = publisher.model.archive as { snapshots: { log_proof: JsonObject }[] };
    const first = archive.snapshots[0];
    if (!first) throw new Error("no snapshot");
    first.log_proof = { ...first.log_proof, head_root: "33".repeat(32) };
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    const snapshot = result.archives[0]?.snapshots[0];
    expect(snapshot?.ok).toBe(false);
    expect(snapshot?.problems).toContainEqual(expect.stringMatching(/^log: log_proof/));
    expect(
      result.items.some((i) => i.problems.some((p) => p.includes("its root is not entry"))),
    ).toBe(true);
  });

  it("confirms the head once on the ledger, and holds items pending when it is archived", async () => {
    const { publisher, discovery, feed } = await setup();
    const log = exampleLog(publisher);
    const active = ledgerAnswering(activeHead(log));
    const confirmed = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      ledger: active,
    });
    expect(active.asked).toEqual([log.head.contract_id]);
    expect(confirmed.log?.ledger?.status).toBe("confirmed");
    expect(confirmed.items.every((i) => i.ok)).toBe(true);

    const archived = ledgerAnswering({ status: "archived", template_id: "" });
    const refused = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      ledger: archived,
    });
    expect(refused.log?.ok).toBe(false);
    expect(refused.items.every((i) => i.status === "pending")).toBe(true);
    expect(refused.heads).toEqual([]);
  });

  it("fails a head whose history on the ledger is not the log's", async () => {
    const { publisher, discovery, feed } = await setup();
    const log = exampleLog(publisher);
    const wrong = { ...log.head.history, size: "3" };
    const result = await verifyLog(feed, {
      discovery,
      fetch: publisher.fetch,
      ledger: ledgerAnswering(activeHead(log, { history: wrong })),
    });
    expect(result.ok).toBe(false);
    expect(result.problems).toContainEqual(expect.stringMatching(/^history \(size 3/));
  });

  it("followFeed keeps the heads it saw and catches a history rebuilt on a later sync", async () => {
    const publisher = fakePublisher();
    const items = publisher.model.items;
    publisher.model.items = items.slice(0, 3);
    const feed = followFeed(BASE, { fetch: publisher.fetch });
    await feed.sync();
    const saved = JSON.parse(JSON.stringify(feed.toJSON()));
    expect(saved.heads).toHaveLength(1);

    publisher.model.log = rebuiltLog(exampleLog(publisher));
    publisher.model.items = items;
    const later = followFeed(BASE, { fetch: publisher.fetch, state: saved });
    const result = await later.sync();
    expect(result.log?.problems).toContainEqual(
      expect.stringMatching(/rebuilt its history: the root of the log's first 2 entries/),
    );
    expect(result.items.every((i) => i.status === "pending")).toBe(true);
    expect(later.toJSON().heads).toEqual(saved.heads);
  });
});
