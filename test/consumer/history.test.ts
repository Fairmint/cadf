/** A feed with a history log, as a consumer reads it. */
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
import type { ArchiveSnapshot, LogDocument } from "../../src/core/types.js";
import type {
  DeclarationFetcher,
  DeclarationLookup,
  ListedDeclaration,
} from "../../src/validate/ledger.js";
import { BASE, copy, fakePublisher, resign } from "./publisher.js";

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
  // The head declares its own entry's as_of, and a correction names the revision before.
  const own = log.entries.at(-1);
  const corrected = log.entries.find(
    (e) => e.as_of === own?.as_of && Number(e.revision) === Number(own?.revision) - 1,
  );
  return {
    status: "active",
    template_id: head.template_id ?? null,
    signatories: [log.publisher.party_id],
    declaration: {
      publisher: log.publisher.party_id,
      observers: [],
      feedId: log.feed_id,
      asOf: own?.as_of ?? "",
      specVersion: "0.5",
      profiles: ["equity-aggregate/0.1"],
      methodologyHash: "",
      mode: "Root",
      merkleRoot: head.merkle_root,
      items: [],
      signingKeyId: "",
      revision: own?.revision ?? "1",
      supersedes: corrected?.contract_id ?? null,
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

/** The archive of the example feed's one snapshot. */
const ARCHIVE = "/example-equity/archive/2027-01-01T00:00:00Z";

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
    // The log itself rebuilt, so its head is recorded: later logs must extend it.
    expect(result.log?.ok).toBe(true);
    expect(result.heads).toEqual([
      expect.objectContaining({ root: exampleLog(publisher).head.history.root }),
    ]);
  });

  it("records the head when only an item's own checks fail", async () => {
    const publisher = fakePublisher();
    const [bad, ...rest] = publisher.model.items;
    if (!bad) throw new Error("no items");
    publisher.model.items = [{ ...bad, value: "1" }, ...rest];
    const discovery = await discover(BASE, { fetch: publisher.fetch });
    const feed = selectFeed(discovery);
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    expect(result.items[0]?.verification.checks.signature.status).toBe("fail");
    expect(result.items[0]?.ok).toBe(false);
    expect(result.items.slice(1).every((i) => i.ok)).toBe(true);
    expect(result.log?.ok).toBe(true);
    expect(result.heads).toEqual([
      expect.objectContaining({ root: exampleLog(publisher).head.history.root }),
    ]);
  });

  it("records the head when the archive's own copy of an item has a bad signature", async () => {
    const publisher = fakePublisher();
    const [bad, other, ...rest] = publisher.model.items;
    if (!bad || !other) throw new Error("no items");
    const forged = {
      ...bad,
      signature: { ...(bad.signature as JsonObject), sig: (other.signature as JsonObject).sig },
    };
    publisher.model.items = [forged, other, ...rest];
    const archive = publisher.model.archive as unknown as { snapshots: ArchiveSnapshot[] };
    const snapshot = archive.snapshots[0];
    if (!snapshot) throw new Error("no snapshot");
    snapshot.items = snapshot.items.map((i) =>
      i.item_id === bad.item_id ? (forged as unknown as typeof i) : i,
    );
    const discovery = await discover(BASE, { fetch: publisher.fetch });
    const result = await syncFeed({
      discovery,
      feed: selectFeed(discovery),
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    const checked = result.archives[0]?.snapshots[0];
    expect(checked?.problems).toContainEqual(expect.stringMatching(/: signature: /));
    expect(checked?.snapshotProblems).toEqual([]);
    expect(result.items[0]?.verification.checks.signature.status).toBe("fail");
    expect(result.items.slice(1).every((i) => i.ok)).toBe(true);
    expect(result.heads).toEqual([
      expect.objectContaining({ root: exampleLog(publisher).head.history.root }),
    ]);
  });

  it("records the head when an archived item fails its own checks and does not bind", async () => {
    const publisher = fakePublisher();
    const archive = publisher.model.archive as unknown as { snapshots: ArchiveSnapshot[] };
    const snapshot = archive.snapshots[0];
    if (!snapshot) throw new Error("no snapshot");
    const index = snapshot.items.findIndex((i) => i.evidence.anchor !== undefined);
    const original = snapshot.items[index] as unknown as JsonObject;
    const evidence = original.evidence as JsonObject;
    const anchor = evidence.anchor as JsonObject;
    // Not signed again: a bad signature, and an anchor that is not its declaration's.
    const unsigned = {
      ...original,
      evidence: { ...evidence, anchor: { ...anchor, record_time: "2027-01-01T00:31:41Z" } },
    };
    snapshot.items[index] = unsigned as unknown as (typeof snapshot.items)[number];
    publisher.model.items = publisher.model.items.map((i) =>
      i.item_id === original.item_id ? unsigned : i,
    );
    const discovery = await discover(BASE, { fetch: publisher.fetch });
    const result = await syncFeed({
      discovery,
      feed: selectFeed(discovery),
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    const checked = result.archives[0]?.snapshots[0];
    expect(checked?.problems).toContainEqual(
      `${original.item_id}: anchor update_id, record_time or mode differs from the declaration`,
    );
    expect(checked?.snapshotProblems).toEqual([]);
    expect(result.heads).toEqual([
      expect.objectContaining({ root: exampleLog(publisher).head.history.root }),
    ]);
  });

  it("records the head when an archive read only for an item that fails its own checks is missing", async () => {
    const publisher = fakePublisher();
    const [forged, ...rest] = publisher.model.items;
    if (!forged) throw new Error("no items");
    publisher.model.items = [{ ...forged, as_of: "2026-12-31T00:00:00Z" }, ...rest];
    const discovery = await discover(BASE, { fetch: publisher.fetch });
    const result = await syncFeed({
      discovery,
      feed: selectFeed(discovery),
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    const missing = result.archives.find((a) => a.asOf === "2026-12-31T00:00:00Z");
    expect(missing?.archive).toBeNull();
    expect(missing?.problems).toContainEqual(expect.stringMatching(/404/));
    expect(result.items[0]?.verification.ok).toBe(false);
    expect(result.items.slice(1).every((i) => i.ok)).toBe(true);
    expect(result.heads).toEqual([
      expect.objectContaining({ root: exampleLog(publisher).head.history.root }),
    ]);
  });

  it.each<[string, (publisher: ReturnType<typeof fakePublisher>) => void]>([
    ["cannot be read", (p) => p.model.failPaths.add(ARCHIVE)],
    ["is no archive", (p) => p.model.raw.set(ARCHIVE, "{}")],
  ])("holds only the items of a snapshot whose archive %s", async (_how, serve) => {
    const { publisher, discovery, feed } = await setup();
    serve(publisher);
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    expect(result.log?.ok).toBe(true);
    expect(result.archives[0]?.archive).toBeNull();
    expect(result.items.every((i) => i.verification.ok && i.status === "pending")).toBe(true);
    expect(result.blocked).toContainEqual(expect.stringMatching(/^archive 2027-01-01T00:00:00Z: /));
    // The head is the log's, and the log was read.
    expect(result.heads).toEqual([
      expect.objectContaining({ root: exampleLog(publisher).head.history.root }),
    ]);
  });

  it("holds only the item that does not bind when its own checks pass", async () => {
    const publisher = fakePublisher();
    const [first, ...rest] = publisher.model.items;
    if (!first) throw new Error("no items");
    const evidence = first.evidence as JsonObject;
    const anchor = evidence.anchor as JsonObject;
    publisher.model.items = [
      await resign({
        ...first,
        evidence: { ...evidence, anchor: { ...anchor, contract_id: `00${"ab".repeat(32)}` } },
      }),
      ...rest,
    ];
    const discovery = await discover(BASE, { fetch: publisher.fetch });
    const result = await syncFeed({
      discovery,
      feed: selectFeed(discovery),
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    expect(result.archives[0]?.snapshots.every((x) => x.snapshotProblems.length === 0)).toBe(true);
    expect(result.items[0]?.verification.ok).toBe(true);
    expect(result.items.map((i) => i.status)).toEqual(["pending", ...rest.map(() => "verified")]);
    expect(result.blocked).toContain(`${first.item_id} did not bind to its snapshot`);
  });

  it("holds a date's items pending when its archive hides a logged correction", async () => {
    const { publisher, discovery, feed } = await setup();
    const first = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
    });
    expect(first.heads).toHaveLength(1);
    const archive = publisher.model.archive as unknown as { snapshots: ArchiveSnapshot[] };
    const correction = archive.snapshots.splice(1, 1)[0] as ArchiveSnapshot;
    publisher.model.items = publisher.model.items.filter(
      (i) => !correction.items.some((c) => c.item_id === i.item_id),
    );
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      heads: first.heads,
    });
    expect(result.log?.ok).toBe(true);
    expect(result.archives[0]?.snapshots.map((x) => x.snapshotProblems)).toEqual([[]]);
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((i) => i.status === "pending")).toBe(true);
    expect(result.items[0]?.problems).toContainEqual(
      `archive: log: log entry 1 (${correction.declaration.contract_id}) is not in the archive`,
    );
    expect(result.heads).toEqual(first.heads);
  });

  it("holds items pending and records no head when an active declaration forks the log", async () => {
    const { publisher, discovery, feed } = await setup();
    const log = exampleLog(publisher);
    const head = activeHead(log);
    if (head.status !== "active" || !head.declaration) throw new Error("not active");
    const fork: ListedDeclaration = {
      contract_id: "00fork",
      template_id: "t",
      declaration: {
        ...head.declaration,
        merkleRoot: "66".repeat(32),
        history: { size: "1", root: "66".repeat(32), previous: null },
      },
    };
    const listing = (listed: () => Promise<ListedDeclaration[]>): DeclarationFetcher => ({
      ...ledgerAnswering(head),
      listActiveDeclarations: listed,
    });
    const forked = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      ledger: listing(async () => [fork]),
    });
    expect(forked.log?.ledger?.status).toBe("confirmed");
    expect(forked.log?.ok).toBe(false);
    expect(forked.log?.problems).toContainEqual(
      expect.stringMatching(/^fork: active declaration 00fork/),
    );
    expect(forked.items.every((i) => i.status === "pending")).toBe(true);
    expect(forked.heads).toEqual([]);

    const throwing = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      ledger: listing(async () => {
        throw new Error("boom");
      }),
    });
    expect(throwing.log?.ok).toBe(false);
    expect(throwing.items.every((i) => i.status === "pending")).toBe(true);
    expect(throwing.heads).toEqual([]);

    const unlisted = await verifyLog(feed, {
      discovery,
      fetch: publisher.fetch,
      ledger: listing(async () => {
        throw new Error("boom");
      }),
    });
    expect(unlisted.ok).toBe(false);
    expect(unlisted.problems).toEqual(["listing the active declarations failed: boom"]);
    expect(unlisted.candidateHeads).toEqual([]);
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

  it("fails the log when the head's previous declaration is still active (route A)", async () => {
    const { publisher, discovery, feed } = await setup();
    const log = exampleLog(publisher);
    const head = activeHead(log);
    if (head.status !== "active" || !head.declaration) throw new Error("not active");
    const first = log.entries[0];
    const previous = log.head.history.previous;
    if (!first || previous === null) throw new Error("the example head has no previous");
    const root = logRoot([
      {
        feedId: log.feed_id,
        asOf: first.as_of,
        revision: first.revision,
        merkleRoot: first.merkle_root,
      },
    ]);
    // A fetcher that reads archived declarations but cannot list the active ones, so no fork check runs.
    const fetcher: DeclarationFetcher = {
      readsArchived: true,
      async fetchDeclaration(contractId) {
        if (contractId === log.head.contract_id) return head;
        return {
          status: "active",
          template_id: head.template_id ?? "",
          signatories: [log.publisher.party_id],
          declaration: {
            ...head.declaration,
            merkleRoot: first.merkle_root,
            revision: first.revision,
            supersedes: null,
            history: { size: "1", root, previous: null },
          },
        };
      },
    };
    const result = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      ledger: fetcher,
    });
    expect(result.log?.ok).toBe(false);
    expect(result.log?.problems).toContainEqual(
      expect.stringMatching(
        /previous declaration .* is still active; a feed has one active declaration/,
      ),
    );
    expect(result.heads).toEqual([]);
  });

  it("holds items pending when the head's archived previous is not a prefix of the log (route A)", async () => {
    const { publisher, discovery, feed } = await setup();
    const log = exampleLog(publisher);
    const head = activeHead(log);
    if (head.status !== "active" || !head.declaration) throw new Error("not active");
    const first = log.entries[0];
    const previous = log.head.history.previous;
    if (!first || previous === null) throw new Error("the example head has no previous");
    const routeA = (
      history: { size: string; root: string; previous: null },
      found = true,
      templateId = head.template_id ?? "",
    ) => {
      const asked: string[] = [];
      const fetcher: DeclarationFetcher & { asked: string[] } = {
        asked,
        readsArchived: true,
        listActiveDeclarations: async () => [],
        async fetchDeclaration(contractId) {
          asked.push(contractId);
          if (contractId === log.head.contract_id) return head;
          if (!found) return { status: "not_found" };
          return {
            status: "archived",
            template_id: templateId,
            signatories: [log.publisher.party_id],
            declaration: {
              ...head.declaration,
              merkleRoot: first.merkle_root,
              revision: first.revision,
              supersedes: null,
              history,
            },
          };
        },
      };
      return fetcher;
    };
    const sync = (ledger: DeclarationFetcher) =>
      syncFeed({
        discovery,
        feed,
        store: new ItemStore(),
        state: null,
        fetch: publisher.fetch,
        ledger,
      });

    const rebuilt = routeA({ size: "1", root: "88".repeat(32), previous: null });
    const refused = await sync(rebuilt);
    expect(rebuilt.asked).toEqual([log.head.contract_id, previous]);
    expect(refused.log?.ok).toBe(false);
    expect(refused.log?.problems).toContainEqual(
      expect.stringMatching(/previous declaration .* is not a prefix/),
    );
    expect(refused.items.every((i) => i.status === "pending")).toBe(true);
    expect(refused.heads).toEqual([]);

    const root = logRoot([
      {
        feedId: log.feed_id,
        asOf: first.as_of,
        revision: first.revision,
        merkleRoot: first.merkle_root,
      },
    ]);
    const prefix = await sync(routeA({ size: "1", root, previous: null }));
    expect(prefix.log?.ok).toBe(true);
    expect(prefix.heads).toHaveLength(1);

    const other = `${"ab".repeat(32)}:Cadf.Declaration:CadfDeclaration`;
    const unreleased = await sync(routeA({ size: "1", root, previous: null }, true, other));
    expect(unreleased.log?.problems).toContainEqual(
      expect.stringMatching(/previous declaration .* is not a released cadf-declaration/),
    );

    const pruned = await sync(routeA({ size: "1", root: "88".repeat(32), previous: null }, false));
    expect(pruned.log?.ok).toBe(true);
    expect(pruned.heads).toHaveLength(1);
  });

  it("fails the log when the route A lookup of the head's previous throws", async () => {
    const { publisher, discovery, feed } = await setup();
    const log = exampleLog(publisher);
    const head = activeHead(log);
    const previous = log.head.history.previous;
    if (previous === null) throw new Error("the example head has no previous");
    const ledger: DeclarationFetcher = {
      readsArchived: true,
      listActiveDeclarations: async () => [],
      async fetchDeclaration(contractId) {
        if (contractId === log.head.contract_id) return head;
        throw new Error("participant unreachable");
      },
    };
    const r = await syncFeed({
      discovery,
      feed,
      store: new ItemStore(),
      state: null,
      fetch: publisher.fetch,
      ledger,
    });
    expect(r.log?.ok).toBe(false);
    expect(r.log?.problems).toContainEqual(
      expect.stringMatching(/ledger lookup failed: .*participant unreachable/),
    );
    expect(r.heads).toEqual([]);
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
