import { describe, expect, it } from "vitest";
import { consistencyProof, logInclusionPath, logLeafHash, logRoot } from "../src/core/log.js";
import type {
  ArchiveSnapshot,
  CadfItem,
  DiscoveryDocument,
  LogDocument,
} from "../src/core/types.js";
import { confirmHead, forkErrors, prefixErrors } from "../src/validate/head.js";
import {
  type DeclarationLookup,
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

/** Entry i: as_of 2027-01-(i+2) at midnight, revision 1, a root of its own. */
function entry(i: number) {
  const day = String(i + 2).padStart(2, "0");
  return { feedId: FEED, asOf: `2027-01-${day}T00:00:00Z`, revision: "1", merkleRoot: rootOf(i) };
}

/**
 * A log of `n` entries as served: the log document and each entry's archive
 * snapshot with its log members.
 */
function servedLog(n: number): { doc: LogDocument; snapshots: ArchiveSnapshot[] } {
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
        history: history(i),
      },
      log_proof: {
        head_size: String(n),
        head_root: root,
        inclusion_path: logInclusionPath(entries, i),
      },
      consistency_proof: i === 0 ? null : consistencyProof(leaves, i, i + 1),
      padding_leaves: [],
      items: [],
    }),
  );
  const doc: LogDocument = {
    spec_version: "0.5",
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
    for (const s of snapshots) expect(snapshotLogErrors(s, log)).toEqual([]);

    const exampleLog = verified(example("log.json") as unknown as LogDocument);
    const archive = example("archive.json") as unknown as { snapshots: ArchiveSnapshot[] };
    for (const s of archive.snapshots) expect(snapshotLogErrors(s, exampleLog)).toEqual([]);
  });

  it("fails a snapshot served without a history", () => {
    const { doc, snapshots } = servedLog(4);
    const log = verified(doc);
    for (const s of snapshots) {
      const { history: _, ...declaration } = s.declaration;
      const unhistoried = { ...s, declaration } as unknown as ArchiveSnapshot;
      expect(snapshotLogErrors(unhistoried, log)).toContainEqual(
        expect.stringMatching(/no history; every declaration carries one/),
      );
      const nulled = { ...s, declaration: { ...s.declaration, history: null } };
      expect(snapshotLogErrors(nulled as unknown as ArchiveSnapshot, log)).toContainEqual(
        expect.stringMatching(/no history/),
      );
    }
  });

  it("fails a null consistency_proof past the log's first entry, and one served for it", () => {
    const { doc, snapshots } = servedLog(5);
    const log = verified(doc);
    for (const [i, s] of snapshots.entries()) {
      if (i === 0) {
        expect(snapshotLogErrors(s, log)).toEqual([]);
        expect(snapshotLogErrors({ ...s, consistency_proof: [] }, log)).toEqual([
          "consistency_proof is served for the log's first entry",
        ]);
      } else
        expect(snapshotLogErrors({ ...s, consistency_proof: null }, log)).toEqual([
          `consistency_proof is null at log_index ${i}; only entry 0 has none`,
        ]);
    }
  });

  it("fails a snapshot that is not its entry, or whose history or proofs are wrong", () => {
    const { doc, snapshots } = servedLog(7);
    const log = verified(doc);
    const s = snapshots[4] as ArchiveSnapshot;
    const history = s.declaration.history as NonNullable<ArchiveSnapshot["declaration"]["history"]>;
    const errorsOf = (changed: ArchiveSnapshot) => snapshotLogErrors(changed, log);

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
      expect.stringMatching(/consistency_proof is null at log_index 4/),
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
    expect(errorsOf({ ...unindexed, declaration: rest } as ArchiveSnapshot)).toEqual([
      expect.stringMatching(/no log_index/),
    ]);
  });

  it("asks to read both again when the archive's proof names a newer head", () => {
    const newer = servedLog(8);
    const log = verified(servedLog(7).doc);
    expect(snapshotLogErrors(newer.snapshots[2] as ArchiveSnapshot, log)).toContainEqual(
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
    const moved = { ...item, as_of: "2026-12-31T00:00:00Z" };
    const rerooted = {
      ...item,
      evidence: { ...item.evidence, anchor: { ...anchor, merkle_root: "44".repeat(32) } },
    };
    expect(itemLogErrors(moved, snapshot)).toHaveLength(1);
    expect(itemLogErrors(rerooted, snapshot)).toHaveLength(1);
  });
});

describe("forkErrors", () => {
  const { doc } = servedLog(6);
  const log = verified(doc);
  const h = (i: number) => ({
    size: String(i + 1),
    root: logRoot(Array.from({ length: i + 1 }, (_, k) => entry(k))),
    previous: i === 0 ? null : cid(i - 1),
  });
  const listed = (i: number, history: LedgerDeclaration["history"] = h(i)): ListedDeclaration => ({
    contract_id: cid(i),
    template_id: "t",
    declaration: { ...ledgerDeclaration(), asOf: entry(i).asOf, merkleRoot: rootOf(i), history },
  });

  it("passes when the head is the feed's one active declaration", () => {
    const otherFeed = listed(3);
    otherFeed.declaration.feedId = "another-feed";
    expect(forkErrors(log, [listed(5), otherFeed])).toEqual([]);
  });

  it("fails a second active declaration, even one whose log is a prefix of the head's", () => {
    expect(forkErrors(log, [listed(5), listed(3)])).toEqual([
      `active declaration ${cid(3)} (log entry 3) is not the head ${cid(5)}; a feed has one active declaration`,
    ]);
  });

  it("fails an active declaration the log does not hold as a fork", () => {
    const unknown: ListedDeclaration = { ...listed(0), contract_id: "00unknown" };
    const forked = listed(3, { size: "4", root: "55".repeat(32), previous: cid(2) });
    forked.contract_id = "00forked";
    expect(forkErrors(log, [unknown, forked])).toEqual([
      "fork: active declaration 00unknown is not in the head's log",
      "fork: active declaration 00forked is not in the head's log",
    ]);
  });
});

describe("prefixErrors", () => {
  const { doc } = servedLog(6);
  const log = verified(doc);
  const x = (i: number): LedgerDeclaration => ({
    ...ledgerDeclaration(),
    asOf: entry(i).asOf,
    merkleRoot: rootOf(i),
    history: {
      size: String(i + 1),
      root: logRoot(Array.from({ length: i + 1 }, (_, k) => entry(k))),
      previous: i === 0 ? null : cid(i - 1),
    },
  });

  it("fails a declaration with no history", () => {
    expect(prefixErrors(log, cid(1), { ...x(1), history: null }, "it")).toEqual([
      "it has no history; every declaration carries one",
    ]);
  });

  it("fails a declaration whose root or log is not its entry's", () => {
    expect(prefixErrors(log, cid(3), { ...x(3), merkleRoot: rootOf(9) }, "it")).toEqual([
      expect.stringMatching(/is not a prefix/),
    ]);
  });

  it("fails a declaration whose entry has another as_of or revision", () => {
    expect(prefixErrors(log, cid(1), { ...x(1), asOf: entry(2).asOf }, "it")).toEqual([
      expect.stringMatching(
        /has asOf 2027-01-04T00:00:00Z; its entry in the head's log has 2027-01-03T00:00:00Z/,
      ),
    ]);
    expect(prefixErrors(log, cid(1), { ...x(1), supersedes: cid(0) }, "it")).toEqual([
      expect.stringMatching(/corrects 00c+0; its entry in the head's log has revision 1$/),
    ]);
    // The same instant written with a fraction is the same as_of.
    expect(
      prefixErrors(log, cid(1), { ...x(1), asOf: "2027-01-03T00:00:00.000000Z" }, "it"),
    ).toEqual([]);
  });
});

function ledgerDeclaration(): LedgerDeclaration {
  return {
    publisher: "p::1",
    observers: [],
    feedId: FEED,
    asOf: "2027-01-07T00:00:00Z",
    specVersion: "0.5",
    profiles: [],
    methodologyHash: "",
    mode: "Root",
    merkleRoot: rootOf(5),
    items: [],
    signingKeyId: "",
    revision: "1",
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
      signatories: ["p::1"],
      declaration: {
        ...ledgerDeclaration(),
        specVersion: d.spec_version,
        history: doc.head.history,
      },
    };
    expect(headMatchErrors(found, doc.head, FEED, d)).toEqual([]);
    const older = { ...found, declaration: { ...found.declaration, specVersion: "0.1" } };
    expect(headMatchErrors(older, doc.head, FEED, d)).toEqual([
      expect.stringMatching(/^specVersion 0\.1; this validator reads 0\.5/),
    ]);
    const later = { ...found, declaration: { ...found.declaration, specVersion: "0.6" } };
    expect(headMatchErrors(later, doc.head, FEED, d)).toEqual([]);
    const stale = { ...found, declaration: { ...found.declaration, history: null } };
    expect(headMatchErrors(stale, doc.head, FEED, d)).toEqual([
      "the declaration has no history; every declaration carries one",
    ]);
  });
});

describe("the head against its log entry", () => {
  const { doc } = servedLog(3);
  // Entry 2 is a correction: revision 2 of entry 1's date, correcting it.
  doc.entries[2] = {
    ...(doc.entries[2] as LogDocument["entries"][number]),
    as_of: entry(1).asOf,
    revision: "2",
  };
  const leaves = doc.entries.map((e) => ({
    feedId: FEED,
    asOf: e.as_of,
    revision: e.revision,
    merkleRoot: e.merkle_root,
  }));
  doc.head.history = { ...doc.head.history, root: logRoot(leaves) };
  const log = verified(doc);
  const discovery = example("discovery.json") as unknown as DiscoveryDocument;
  const d = { ...discovery, publisher: { ...discovery.publisher, party_id: "p::1" } };
  const x: LedgerDeclaration = {
    ...ledgerDeclaration(),
    merkleRoot: rootOf(2),
    asOf: entry(1).asOf,
    revision: "2",
    supersedes: cid(1),
    history: doc.head.history,
  };
  const confirm = (changes: Partial<LedgerDeclaration>) => {
    const lookup: DeclarationLookup = {
      status: "active",
      template_id: `${discovery.declaration_template.package_id}:Cadf.Declaration:CadfDeclaration`,
      signatories: ["p::1"],
      declaration: { ...x, ...changes },
    };
    return confirmHead({ fetchDeclaration: async () => lookup }, log, d);
  };

  it("confirms a head that declares its entry's as_of and revision", async () => {
    expect(await confirm({})).toMatchObject({ status: "confirmed" });
  });

  it("fails a head whose as_of is not its entry's", async () => {
    expect(await confirm({ asOf: entry(2).asOf })).toEqual({
      status: "failed",
      problems: [expect.stringMatching(/^the head has asOf 2027-01-04T00:00:00Z; its entry/)],
    });
  });

  it("fails a head whose ledger revision is not its entry's", async () => {
    expect(await confirm({ revision: "3" })).toEqual({
      status: "failed",
      problems: ["the head has revision 3; its entry in the head's log has revision 2"],
    });
    // Revision 1 with no supersedes is consistent on its own, but not the entry's revision 2.
    expect(await confirm({ revision: "1", supersedes: null })).toEqual({
      status: "failed",
      problems: [
        "the head has revision 1; its entry in the head's log has revision 2",
        expect.stringMatching(/^the head corrects nothing; its entry .* has revision 2$/),
      ],
    });
  });

  it("fails a head with no revision or no history", async () => {
    expect(await confirm({ revision: null })).toEqual({
      status: "failed",
      problems: ["the head has no revision; every declaration carries one"],
    });
    expect(await confirm({ history: null })).toEqual({
      status: "failed",
      problems: ["the declaration has no history; every declaration carries one"],
    });
  });

  it("fails a head whose supersedes does not fit its entry's revision", async () => {
    expect(await confirm({ supersedes: null })).toEqual({
      status: "failed",
      problems: [expect.stringMatching(/^the head corrects nothing; its entry .* has revision 2$/)],
    });
    expect(await confirm({ supersedes: cid(0) })).toEqual({
      status: "failed",
      problems: [
        expect.stringMatching(
          /corrects 00c+0, whose entry is 2027-01-02T00:00:00Z revision 1, not/,
        ),
      ],
    });
    expect(await confirm({ supersedes: "00unknown" })).toEqual({
      status: "failed",
      problems: [expect.stringMatching(/corrects 00unknown, which has no entry in the head's log/)],
    });
  });

  it("checks a declaration with a history against its entry too", () => {
    expect(prefixErrors(log, cid(2), x, "it")).toEqual([]);
    expect(prefixErrors(log, cid(2), { ...x, asOf: entry(0).asOf }, "it")).toEqual([
      expect.stringMatching(/^it has asOf 2027-01-02T00:00:00Z; its entry/),
    ]);
    expect(prefixErrors(log, cid(2), { ...x, revision: "3" }, "it")).toEqual([
      "it has revision 3; its entry in the head's log has revision 2",
    ]);
    expect(prefixErrors(log, cid(2), { ...x, revision: null }, "it")).toEqual([
      "it has no revision; every declaration carries one",
    ]);
  });
});

describe("observer changes in the log", () => {
  const oc = (name: string) => `00${name.padEnd(64, "0")}`;
  /** A log of 6 whose entry 3 was replaced once (then advanced) and whose head twice. */
  function changed(): { doc: LogDocument; snapshots: ArchiveSnapshot[] } {
    const served = servedLog(6);
    const { doc, snapshots } = served;
    (doc.entries[3] as LogDocument["entries"][number]).observer_changes = [oc("e3")];
    (doc.entries[5] as LogDocument["entries"][number]).observer_changes = [oc("e5a"), oc("e5b")];
    doc.head.contract_id = oc("e5b");
    const s4 = snapshots[4] as ArchiveSnapshot;
    s4.declaration.history = {
      ...(s4.declaration.history as NonNullable<typeof s4.declaration.history>),
      previous: oc("e3"),
    };
    return served;
  }

  it("takes the last entry's newest declaration as the head, and an entry's newest as previous", () => {
    const { doc, snapshots } = changed();
    const log = verified(doc);
    expect(snapshotLogErrors(snapshots[4] as ArchiveSnapshot, log)).toEqual([]);
    expect(snapshotLogErrors(snapshots[5] as ArchiveSnapshot, log)).toEqual([]);
    // The declaration an observer change replaced is not what the next one follows.
    const stale = changed().snapshots[4] as ArchiveSnapshot;
    stale.declaration.history = {
      ...(stale.declaration.history as NonNullable<typeof stale.declaration.history>),
      previous: cid(3),
    };
    expect(snapshotLogErrors(stale, log)).toEqual([
      expect.stringMatching(/^history.previous is 00c+3; the entry before is 00e3/),
    ]);
  });

  it("fails a head that is not the last entry's newest declaration", () => {
    const { doc } = changed();
    doc.head.contract_id = cid(5);
    expect(verifyLogDocument(doc, FEED).errors).toEqual(["the last entry is not the head"]);
    const replaced = changed().doc;
    replaced.head.contract_id = oc("e5a");
    expect(verifyLogDocument(replaced, FEED).errors).toEqual(["the last entry is not the head"]);
  });

  it("fails a head whose previous is the declaration an observer change replaced", () => {
    const { doc } = changed();
    (doc.entries[4] as LogDocument["entries"][number]).observer_changes = [oc("e4")];
    expect(verifyLogDocument(doc, FEED).errors).toEqual([
      expect.stringMatching(/^head.history.previous is 00c+4; the entry before the head is 00e4/),
    ]);
  });

  it("fails a declaration listed twice", () => {
    const { doc } = changed();
    (doc.entries[3] as LogDocument["entries"][number]).observer_changes = [cid(2)];
    expect(verifyLogDocument(doc, FEED).errors).toEqual([`declaration ${cid(2)} is listed twice`]);
  });

  it("finds an observer change's own entry in the prefix check, and only the head is active", () => {
    const log = verified(changed().doc);
    const h3 = {
      size: "4",
      root: logRoot(Array.from({ length: 4 }, (_, k) => entry(k))),
      previous: cid(2),
    };
    const copy = {
      ...ledgerDeclaration(),
      asOf: entry(3).asOf,
      merkleRoot: rootOf(3),
      history: h3,
    };
    expect(prefixErrors(log, oc("e3"), copy, "it")).toEqual([]);
    const listed: ListedDeclaration = {
      contract_id: oc("e3"),
      template_id: "t",
      declaration: copy,
    };
    // Only the head is active: an earlier entry's copy, or the declaration it replaced, is not.
    expect(forkErrors(log, [listed])).toEqual([
      expect.stringMatching(/^active declaration 00e3.* \(log entry 3\) is not the head 00e5b/),
    ]);
    expect(forkErrors(log, [{ ...listed, contract_id: cid(3) }])).toEqual([
      expect.stringMatching(/^active declaration 00c+3 \(log entry 3\) is not the head/),
    ]);
    // The head's newest copy passes; one the log does not list is a fork, whatever it holds.
    expect(forkErrors(log, [{ ...listed, contract_id: oc("e5b") }])).toEqual([]);
    expect(forkErrors(log, [{ ...listed, contract_id: oc("stray") }])).toEqual([
      expect.stringMatching(/^fork: active declaration 00stray/),
    ]);
  });
});
