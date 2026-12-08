/**
 * The history log checks as pure functions: the log document rebuilt,
 * recorded heads, a snapshot's entry, history and proofs, an item's root in
 * the log, the fork check, and the ledger's `history`.
 */
import { describe, expect, it } from "vitest";
import { consistencyProof, logInclusionPath, logLeafHash, logRoot } from "../src/core/log.js";
import type {
  ArchiveSnapshot,
  CadfItem,
  DiscoveryDocument,
  LogDocument,
} from "../src/core/types.js";
import { forkErrors } from "../src/validate/head.js";
import {
  headMatchErrors,
  type LedgerDeclaration,
  type ListedDeclaration,
  parseDeclarationArgument,
} from "../src/validate/ledger.js";
import {
  type FeedLog,
  itemLogErrors,
  type RecordedHead,
  recordedHeadErrors,
  snapshotLogErrors,
  verifyLogDocument,
} from "../src/validate/log.js";
import { example } from "./consumer/publisher.js";

const FEED = "example-equity";
const cid = (i: number) => `00${String(i).padStart(64, "c")}`;
const rootOf = (i: number) => (i % 16).toString(16).repeat(64);

/** Entry i: date 2027-01-(i+1), revision 1, a root of its own. */
function entry(i: number) {
  const day = String(i + 1).padStart(2, "0");
  return { feedId: FEED, asOf: `2027-01-${day}T23:59:59Z`, revision: "1", merkleRoot: rootOf(i) };
}

/**
 * A log of `n` entries as served: the log document and each entry's archive
 * snapshot with its log members, the first `legacy` created without a history.
 */
function servedLog(n: number, legacy = 0): { doc: LogDocument; snapshots: ArchiveSnapshot[] } {
  const entries = Array.from({ length: n }, (_, i) => entry(i));
  const leaves = entries.map(logLeafHash);
  const root = logRoot(entries);
  const history = (i: number) => ({
    size: String(i + 1),
    root: logRoot(entries.slice(0, i + 1)),
    previous: i === 0 ? null : cid(i - 1),
  });
  const snapshots = entries.map(
    (e, i): ArchiveSnapshot => ({
      revision: "1",
      as_of: e.asOf,
      methodology_url: "https://feed.example.com/methodology/m",
      methodology_sha256: "aa".repeat(32),
      signing_key_id: "k",
      declaration: {
        contract_id: cid(i),
        update_id: `1220${"dd".repeat(32)}`,
        record_time: e.asOf,
        mode: "root",
        merkle_root: e.merkleRoot,
        tree_size: "2",
        created_event_blob: null,
        supersedes: null,
        log_index: String(i),
        history: i < legacy ? null : history(i),
      },
      log_proof: {
        head_size: String(n),
        head_root: root,
        inclusion_path: logInclusionPath(entries, i),
      },
      consistency_proof: i <= legacy ? null : consistencyProof(leaves, i, i + 1),
      padding_leaves: [],
      items: [],
    }),
  );
  const doc: LogDocument = {
    spec_version: "0.2",
    feed_id: FEED,
    publisher: { party_id: "p::1", display_name: "P" },
    network: "devnet",
    generated_at: "2027-02-01T00:00:00Z",
    head: {
      contract_id: cid(n - 1),
      update_id: `1220${"dd".repeat(32)}`,
      record_time: "2027-02-01T00:00:00Z",
      mode: "root",
      merkle_root: rootOf(n - 1),
      history: history(n - 1),
      created_event_blob: null,
    },
    entries: entries.map((e, i) => ({
      log_index: String(i),
      as_of: e.asOf,
      revision: e.revision,
      merkle_root: e.merkleRoot,
      contract_id: cid(i),
      active: i === n - 1,
    })),
  };
  return { doc, snapshots };
}

function verified(doc: LogDocument): FeedLog {
  const { log, errors } = verifyLogDocument(doc, FEED);
  expect(errors).toEqual([]);
  if (!log) throw new Error("log did not verify");
  return log;
}

function head(size: number, root: string): RecordedHead {
  return { feed_id: FEED, size: String(size), root, contract_id: cid(size - 1), seen_at: "t" };
}

describe("verifyLogDocument", () => {
  it("rebuilds the spec's example log to its head's root", () => {
    const doc = example("log.json") as unknown as LogDocument;
    expect(verifyLogDocument(doc, FEED).errors).toEqual([]);
  });

  it("refuses a log whose entries do not rebuild to the head, or that misnames the head", () => {
    const changed = servedLog(5).doc;
    const second = changed.entries[1];
    if (second) second.revision = "2";
    expect(verifyLogDocument(changed, FEED).log).toBeNull();
    expect(verifyLogDocument(changed, FEED).errors).toContainEqual(
      expect.stringMatching(/rebuilt from its entries has root/),
    );

    const misnamed = servedLog(5).doc;
    misnamed.head.history = { ...misnamed.head.history, previous: cid(1) };
    expect(verifyLogDocument(misnamed, FEED).errors).toContainEqual(
      expect.stringMatching(/head.history.previous/),
    );

    const renumbered = servedLog(3).doc;
    const third = renumbered.entries[2];
    if (third) third.log_index = "3";
    expect(verifyLogDocument(renumbered, FEED).errors).toContain("entry 2 has log_index 3");
  });
});

describe("recordedHeadErrors", () => {
  const { doc } = servedLog(9);
  const log = verified(doc);
  const prefix = (m: number) => logRoot(Array.from({ length: m }, (_, i) => entry(i)));

  it("passes every earlier head of the same log, and ignores other feeds", () => {
    const heads = [1, 4, 8, 9].map((m) => head(m, prefix(m)));
    expect(recordedHeadErrors(log, heads)).toEqual([]);
    expect(recordedHeadErrors(log, [{ ...head(3, "00".repeat(32)), feed_id: "other" }])).toEqual(
      [],
    );
  });

  it("fails a recorded head the log no longer extends, or one past its end", () => {
    const rebuilt = logRoot([entry(0), { ...entry(1), merkleRoot: "ee".repeat(32) }, entry(2)]);
    expect(recordedHeadErrors(log, [head(3, rebuilt)])).toEqual([
      expect.stringMatching(/rebuilt its history: the root of the log's first 3 entries/),
    ]);
    expect(recordedHeadErrors(log, [head(10, prefix(9))])).toEqual([
      expect.stringMatching(/^the log shrank/),
    ]);
  });
});

describe("snapshotLogErrors", () => {
  it("passes every snapshot of a log, and of the spec's example archive", () => {
    const { doc, snapshots } = servedLog(13);
    const log = verified(doc);
    for (const s of snapshots) expect(snapshotLogErrors(s, log, true)).toEqual([]);

    const exampleLog = verified(example("log.json") as unknown as LogDocument);
    const archive = example("archive.json") as unknown as { snapshots: ArchiveSnapshot[] };
    for (const s of archive.snapshots) expect(snapshotLogErrors(s, exampleLog, true)).toEqual([]);
  });

  it("passes declarations from before the move to a log, which have no history or proof", () => {
    const { doc, snapshots } = servedLog(6, 3);
    const log = verified(doc);
    for (const [i, s] of snapshots.entries())
      expect(snapshotLogErrors(s, log, i > 0 && i - 1 >= 3)).toEqual([]);
  });

  it("fails a snapshot that is not its entry, or whose history or proofs are wrong", () => {
    const { doc, snapshots } = servedLog(7);
    const log = verified(doc);
    const s = snapshots[4] as ArchiveSnapshot;
    const history = s.declaration.history as NonNullable<ArchiveSnapshot["declaration"]["history"]>;
    const errorsOf = (changed: ArchiveSnapshot) => snapshotLogErrors(changed, log, true);

    expect(errorsOf({ ...s, revision: "2" })).toContainEqual(
      expect.stringMatching(/entry 4 is not this snapshot/),
    );
    expect(
      errorsOf({
        ...s,
        declaration: {
          ...s.declaration,
          history: { ...history, size: "4" },
        },
      }),
    ).toContainEqual(expect.stringMatching(/history.size is 4/));
    expect(errorsOf({ ...s, consistency_proof: [] })).toContainEqual(
      expect.stringMatching(/consistency_proof does not prove/),
    );
    expect(errorsOf({ ...s, consistency_proof: null })).toContainEqual(
      expect.stringMatching(/previous declaration has a history/),
    );
    const path = s.log_proof?.inclusion_path ?? [];
    const proof = {
      head_size: "7",
      head_root: doc.head.history.root,
      inclusion_path: path.slice(1),
    };
    expect(errorsOf({ ...s, log_proof: proof })).toContainEqual(
      expect.stringMatching(/^log_proof/),
    );
    const { declaration, ...unindexed } = s;
    const { log_index: _, ...rest } = declaration;
    expect(errorsOf({ ...unindexed, declaration: rest })).toEqual([
      expect.stringMatching(/no log_index/),
    ]);
  });

  it("asks to read both again when the archive's proof names a newer head", () => {
    const newer = servedLog(8);
    const log = verified(servedLog(7).doc);
    expect(snapshotLogErrors(newer.snapshots[2] as ArchiveSnapshot, log, true)).toContainEqual(
      expect.stringMatching(/a new head arrived/),
    );
  });
});

describe("itemLogErrors", () => {
  const archive = example("archive.json") as unknown as { snapshots: ArchiveSnapshot[] };
  const snapshot = archive.snapshots[0] as ArchiveSnapshot;
  const item = snapshot.items[0] as CadfItem;

  it("folds the entry built from the item to the head root", () => {
    expect(itemLogErrors(item, snapshot)).toEqual([]);
  });

  it("fails an item of another root or date than its entry", () => {
    const anchor = item.evidence.anchor as NonNullable<CadfItem["evidence"]["anchor"]>;
    const moved = { ...item, as_of: "2026-12-30T23:59:59Z" };
    const rerooted = {
      ...item,
      evidence: { ...item.evidence, anchor: { ...anchor, merkle_root: "44".repeat(32) } },
    };
    expect(itemLogErrors(moved, snapshot)).toHaveLength(1);
    expect(itemLogErrors(rerooted, snapshot)).toHaveLength(1);
  });
});

describe("forkErrors", () => {
  const { doc } = servedLog(6, 2);
  const log = verified(doc);
  const listed = (i: number, history: LedgerDeclaration["history"]): ListedDeclaration => ({
    contract_id: cid(i),
    template_id: "t",
    declaration: { ...ledgerDeclaration(), asOf: entry(i).asOf, merkleRoot: rootOf(i), history },
  });

  it("allows the head, a declaration whose log is a prefix, and a legacy declaration with an entry", () => {
    const h = (i: number) => ({
      size: String(i + 1),
      root: logRoot(Array.from({ length: i + 1 }, (_, k) => entry(k))),
      previous: cid(i - 1),
    });
    expect(forkErrors(log, [listed(5, h(5)), listed(3, h(3)), listed(0, null)])).toEqual([]);
  });

  it("fails an active declaration that forks the log, or one the log does not hold", () => {
    const fork = { size: "4", root: "55".repeat(32), previous: cid(2) };
    const unknown: ListedDeclaration = { ...listed(0, null), contract_id: "00unknown" };
    expect(forkErrors(log, [listed(3, fork), unknown])).toEqual([
      expect.stringMatching(/^fork: active declaration/),
      expect.stringMatching(/no history and no entry/),
    ]);
  });

  it("fails an active declaration whose root is not its entry's", () => {
    const h = {
      size: "4",
      root: logRoot(Array.from({ length: 4 }, (_, k) => entry(k))),
      previous: cid(2),
    };
    const other = listed(3, h);
    other.declaration.merkleRoot = rootOf(9);
    expect(forkErrors(log, [other])).toEqual([expect.stringMatching(/is not a prefix/)]);
  });

  it("fails a legacy declaration whose entry commits another root", () => {
    const legacy = listed(1, null);
    legacy.declaration.merkleRoot = rootOf(9);
    expect(forkErrors(log, [legacy])).toEqual([
      expect.stringMatching(/no history and its entry in the head's log commits root/),
    ]);
  });

  it("fails a legacy declaration whose entry has another as_of or revision", () => {
    const moved = listed(1, null);
    moved.declaration.asOf = entry(2).asOf;
    expect(forkErrors(log, [moved])).toEqual([
      expect.stringMatching(/its entry in the head's log has as_of 2027-01-02T23:59:59Z, not its/),
    ]);
    const correction = listed(1, null);
    correction.declaration.supersedes = cid(0);
    expect(forkErrors(log, [correction])).toEqual([
      expect.stringMatching(/its entry in the head's log has revision 1, but it corrects 00/),
    ]);
    // The same instant written with a fraction is the same as_of.
    const precise = listed(1, null);
    precise.declaration.asOf = "2027-01-02T23:59:59.000000Z";
    expect(forkErrors(log, [precise])).toEqual([]);
  });
});

function ledgerDeclaration(): LedgerDeclaration {
  return {
    publisher: "p::1",
    observers: [],
    feedId: FEED,
    asOf: "2027-01-06T23:59:59Z",
    specVersion: "0.2",
    profiles: [],
    methodologyHash: "",
    mode: "Root",
    merkleRoot: rootOf(5),
    items: [],
    signingKeyId: "",
    supersedes: null,
    history: null,
  };
}

describe("the ledger's history", () => {
  const base = {
    ...ledgerDeclaration(),
    mode: "Root",
    supersedes: null,
    history: undefined,
  };

  it("parses an absent, a null, a plain and a { Some } history", () => {
    const h = { size: "3", root: "66".repeat(32), previous: { Some: "00prev" } };
    expect(parseDeclarationArgument(base).history).toBeNull();
    expect(parseDeclarationArgument({ ...base, history: null }).history).toBeNull();
    expect(parseDeclarationArgument({ ...base, history: { Some: h } }).history).toEqual({
      size: "3",
      root: "66".repeat(32),
      previous: "00prev",
    });
    expect(
      parseDeclarationArgument({ ...base, history: { ...h, size: 1, previous: null } }).history,
    ).toEqual({ size: "1", root: "66".repeat(32), previous: null });
    expect(() => parseDeclarationArgument({ ...base, history: { ...h, size: "0" } })).toThrow(
      /size/,
    );
  });

  it("matches a head against the log document's head, history included", () => {
    const { doc } = servedLog(6);
    const discovery = example("discovery.json") as unknown as DiscoveryDocument;
    const d = { ...discovery, publisher: { ...discovery.publisher, party_id: "p::1" } };
    const found = {
      template_id: discovery.declaration_template.package_id
        ? `${discovery.declaration_template.package_id}:Cadf.Declaration:CadfDeclaration`
        : null,
      declaration: { ...ledgerDeclaration(), history: doc.head.history },
    };
    expect(headMatchErrors(found, doc.head, FEED, d)).toEqual([]);
    const stale = { ...found, declaration: { ...found.declaration, history: null } };
    expect(headMatchErrors(stale, doc.head, FEED, d)).toEqual([
      expect.stringMatching(/^history \(none\) is not the served size 6/),
    ]);
  });
});
