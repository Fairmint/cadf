/**
 * `validateFeed` on a feed with a history log (the spec's example documents,
 * served by the consumer tests' fake publisher): the log rebuilt and checked
 * against recorded heads, each snapshot and item in it, and the ledger check
 * through the head with the fork check.
 */
import { describe, expect, it } from "vitest";
import type { FetchLike, JsonObject } from "../src/consumer/index.js";
import { logRoot } from "../src/core/log.js";
import type { ArchiveSnapshot, LogDocument } from "../src/core/types.js";
import type { HttpClient } from "../src/validate/http.js";
import type {
  DeclarationFetcher,
  DeclarationLookup,
  LedgerDeclaration,
  ListedDeclaration,
} from "../src/validate/ledger.js";
import type { RecordedHead } from "../src/validate/log.js";
import { type ValidateOptions, validateFeed } from "../src/validate/validator.js";
import { BASE, equivocate, fakePublisher, resign } from "./consumer/publisher.js";

function httpOver(fetch: FetchLike): HttpClient {
  return {
    async get(url, headers = {}) {
      const res = await fetch(url, { method: "GET", headers: { ...headers } });
      return { status: res.status, header: (n) => res.headers.get(n), body: await res.text() };
    },
  };
}

function setup() {
  const publisher = fakePublisher();
  const archive = publisher.model.archive as unknown as { snapshots: ArchiveSnapshot[] };
  const log = publisher.model.log as unknown as LogDocument;
  const run = (options: Partial<ValidateOptions> = {}) =>
    validateFeed({ baseUrl: BASE, http: httpOver(publisher.fetch), since: "start", ...options });
  return { publisher, archive, log, run };
}

/** A snapshot's declaration as the ledger holds it. */
function onLedger(s: ArchiveSnapshot, log: LogDocument): LedgerDeclaration {
  return {
    publisher: log.publisher.party_id,
    observers: [],
    feedId: log.feed_id,
    asOf: s.as_of,
    specVersion: "0.2",
    profiles: ["equity/0.1"],
    methodologyHash: s.methodology_sha256,
    mode: "Root",
    merkleRoot: s.declaration.merkle_root,
    items: [],
    signingKeyId: s.signing_key_id,
    supersedes: s.declaration.supersedes,
    history: s.declaration.history ?? null,
  };
}

function ledger(
  lookups: Map<string, DeclarationLookup>,
  active?: ListedDeclaration[],
): DeclarationFetcher & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async fetchDeclaration(contractId) {
      asked.push(contractId);
      return lookups.get(contractId) ?? { status: "not_found" };
    },
    ...(active ? { listActiveDeclarations: async () => active } : {}),
  };
}

function findings(report: Awaited<ReturnType<typeof validateFeed>>, check: string) {
  return report.findings.filter((f) => f.check === check).map((f) => `${f.status} ${f.message}`);
}

describe("validateFeed on a feed with a log", () => {
  it("rebuilds the log, checks each snapshot and item in it, and reports the head", async () => {
    const { log, run } = setup();
    const report = await run();
    expect(report.counts.log.fail).toBe(0);
    expect(report.counts["item.log"]).toMatchObject({ pass: 6, fail: 0 });
    // The log document's ETag, schema and rebuild, the consistency route's schema and
    // proof, then each of the two snapshots.
    expect(report.counts.log.pass).toBe(7);
    // The fake feed fails other checks (it serves no keys or Atom feed), none of which
    // withholds the head.
    expect(report.ok).toBe(false);
    expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    expect(log.head.history.size).toBe("2");
  });

  it("fails a log that does not extend a recorded head, and does not record its head", async () => {
    const { run } = setup();
    const recorded: RecordedHead = {
      feed_id: "example-equity",
      size: "1",
      root: "77".repeat(32),
      contract_id: "00earlier",
      seen_at: "2027-01-01T00:00:00Z",
    };
    const report = await run({ recordedHeads: [recorded] });
    expect(report.ok).toBe(false);
    expect(findings(report, "log")).toContainEqual(
      expect.stringMatching(/^fail the publisher rebuilt its history/),
    );
    expect(report.heads).toEqual([recorded]);
  });

  it("fails a feed with recorded heads whose discovery says keep-active", async () => {
    const { publisher, archive, run } = setup();
    const recorded: RecordedHead = {
      feed_id: "example-equity",
      size: "2",
      root: "77".repeat(32),
      contract_id: "00earlier",
      seen_at: "2027-01-01T00:00:00Z",
    };
    const discovery = publisher.model.discovery as { feeds: Record<string, unknown>[] };
    const feed = discovery.feeds[0] as Record<string, unknown>;
    feed.history = "keep-active";
    delete feed.log_url;
    for (const s of archive.snapshots as unknown as {
      [k: string]: unknown;
      declaration: Record<string, unknown>;
    }[]) {
      delete s.log_proof;
      delete s.consistency_proof;
      delete s.declaration.log_index;
      delete s.declaration.history;
    }
    const report = await run({ recordedHeads: [recorded] });
    expect(report.ok).toBe(false);
    expect(findings(report, "log")).toContainEqual(
      expect.stringMatching(/^fail discovery says keep-active, but 1 head\(s\) of this feed/),
    );
    expect(report.heads).toEqual([recorded]);
  });

  describe("recording the head", () => {
    it("records it when an item fails only its own checks", async () => {
      const { publisher, run } = setup();
      const [bad, ...rest] = publisher.model.items;
      if (!bad) throw new Error("no items");
      publisher.model.items = [{ ...bad, value: "1" }, ...rest];
      const report = await run();
      expect(report.findings).toContainEqual(
        expect.objectContaining({ check: "item.signature", status: "fail" }),
      );
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("does not record it when an item whose own checks pass does not bind", async () => {
      const { publisher, run } = setup();
      const [first, ...rest] = publisher.model.items;
      if (!first) throw new Error("no items");
      const evidence = first.evidence as JsonObject;
      const anchor = evidence.anchor as JsonObject;
      const elsewhere = await resign({
        ...first,
        evidence: { ...evidence, anchor: { ...anchor, contract_id: `00${"ab".repeat(32)}` } },
      });
      publisher.model.items = [elsewhere, ...rest];
      const report = await run();
      const own = ["item.signature", "item.anchor", "item.methodology", "item.release"];
      expect(
        report.findings.filter(
          (f) => f.subject === first.item_id && own.includes(f.check) && f.status === "fail",
        ),
      ).toEqual([]);
      expect(findings(report, "declaration")).toContainEqual(
        expect.stringMatching(/^fail declaration 00(ab)+ is not in the archive for 2026-12-31/),
      );
      expect(report.heads).toEqual([]);
    });

    it("records it when items citing one unreadable methodology also do not bind", async () => {
      const { publisher, run } = setup();
      const [a, b, ...rest] = publisher.model.items;
      if (!a || !b) throw new Error("no items");
      publisher.model.items = [await equivocate(a, "1"), await equivocate(b, "2"), ...rest];
      publisher.model.failPaths.add("/methodology/example-equity-0.1");
      const report = await run();
      // Each item failed its own methodology check (reported once, for the URL) and its binding.
      expect(findings(report, "methodology")).toContainEqual(
        expect.stringMatching(/^fail HTTP 500/),
      );
      for (const id of [a.item_id, b.item_id])
        expect(
          report.findings.filter((f) => f.subject === id && f.check === "declaration"),
        ).toContainEqual(expect.objectContaining({ status: "fail" }));
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("does not record it when a log entry of a date checked is not in its archive", async () => {
      const { publisher, archive, run } = setup();
      const correction = archive.snapshots.splice(1, 1)[0] as ArchiveSnapshot;
      publisher.model.items = publisher.model.items.filter(
        (i) => !correction.items.some((c) => c.item_id === i.item_id),
      );
      const report = await run();
      expect(findings(report, "log")).toContainEqual(
        expect.stringMatching(/^fail log entry 1 \(00[0-9a-f]+\) is not in the archive/),
      );
      expect(report.counts.declaration.fail).toBe(0);
      expect(report.heads).toEqual([]);
    });

    it("does not record it when a snapshot fails", async () => {
      const { archive, run } = setup();
      const first = archive.snapshots[0] as unknown as { log_proof: Record<string, unknown> };
      first.log_proof = { ...first.log_proof, head_root: "33".repeat(32) };
      const report = await run();
      expect(findings(report, "log")).toContainEqual(expect.stringMatching(/^fail log_proof/));
      expect(report.heads).toEqual([]);
    });

    it("records it whatever fails in another feed", async () => {
      const { publisher, run } = setup();
      const discovery = publisher.model.discovery as { feeds: Record<string, unknown>[] };
      const other: Record<string, unknown> = { ...discovery.feeds[0], feed_id: "other-feed" };
      other.history = "keep-active";
      delete other.log_url;
      discovery.feeds.push(other);
      const otherHead: RecordedHead = {
        feed_id: "other-feed",
        size: "1",
        root: "77".repeat(32),
        contract_id: "00other",
        seen_at: "2027-01-01T00:00:00Z",
      };
      const report = await run({ recordedHeads: [otherHead] });
      expect(findings(report, "log")).toContainEqual(
        expect.stringMatching(/^fail discovery says keep-active, but 1 head\(s\) of this feed/),
      );
      expect(report.heads.map((h) => [h.feed_id, h.size])).toEqual([
        ["other-feed", "1"],
        ["example-equity", "2"],
      ]);
    });
  });

  it("fails a consistency route whose proof does not verify", async () => {
    const { publisher, log, run } = setup();
    publisher.model.raw.set(
      "/example-equity/log/consistency",
      JSON.stringify({
        from: "1",
        to: "2",
        head_root: log.head.history.root,
        proof: ["00".repeat(32)],
      }),
    );
    const report = await run();
    expect(findings(report, "log")).toContainEqual(
      expect.stringMatching(/^fail the proof does not show the log of 1 entries/),
    );
  });

  it("reads every page of a paged log", async () => {
    const { publisher, log, run } = setup();
    const [first, second] = log.entries;
    publisher.model.raw.set(
      "/example-equity/log",
      JSON.stringify({ ...log, entries: [first], next_start: "1" }),
    );
    const pages: string[] = [];
    const fetch = publisher.fetch;
    publisher.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/example-equity/log" && u.searchParams.get("start") === "1") {
        pages.push(u.search);
        return fetch(`${u.origin}/example-equity/log-page-2`, init);
      }
      return fetch(url, init);
    };
    publisher.model.raw.set(
      "/example-equity/log-page-2",
      JSON.stringify({ ...log, entries: [second] }),
    );
    const report = await run();
    expect(pages).toEqual(["?start=1"]);
    expect(report.counts.log.fail).toBe(0);
    expect(report.counts["item.log"]).toMatchObject({ pass: 6, fail: 0 });
  });

  it("fails a log entry the archive of its date does not serve", async () => {
    const { archive, run } = setup();
    archive.snapshots.splice(0, 1);
    const report = await run();
    expect(findings(report, "log")).toContainEqual(
      expect.stringMatching(/^fail log entry 0 \(00[0-9a-f]+\) is not in the archive/),
    );
  });

  describe("--ledger", () => {
    function lookups(archive: { snapshots: ArchiveSnapshot[] }, log: LogDocument) {
      const head = archive.snapshots.find(
        (s) => s.declaration.contract_id === log.head.contract_id,
      );
      if (!head) throw new Error("no head snapshot");
      return new Map<string, DeclarationLookup>([
        [
          log.head.contract_id,
          {
            status: "active",
            template_id: log.head.template_id ?? null,
            declaration: onLedger(head, log),
          },
        ],
      ]);
    }

    it("confirms the head once and passes the archived snapshot as covered by it", async () => {
      const { archive, log, run } = setup();
      const fetcher = ledger(lookups(archive, log), []);
      const report = await run({ ledger: fetcher, verbose: true });
      expect(fetcher.asked).toEqual([log.head.contract_id]);
      expect(report.counts.ledger.fail).toBe(0);
      expect(findings(report, "ledger")).toEqual(
        expect.arrayContaining([
          "pass the head of example-equity is active and holds the log's root and size",
          "pass no active declaration forks the log",
          "pass declaration for 2026-12-31 r1 is covered by the head",
          "pass the head matches its snapshot",
        ]),
      );
    });

    it("fails an active declaration that forks the log", async () => {
      const { archive, log, run } = setup();
      const first = archive.snapshots[0] as ArchiveSnapshot;
      const fork: ListedDeclaration = {
        contract_id: "00fork",
        template_id: log.head.template_id ?? "",
        declaration: {
          ...onLedger(first, log),
          history: { size: "2", root: "88".repeat(32), previous: first.declaration.contract_id },
        },
      };
      const report = await run({ ledger: ledger(lookups(archive, log), [fork]) });
      expect(findings(report, "ledger")).toEqual([
        expect.stringMatching(/^fail fork: active declaration 00fork/),
      ]);
    });

    it("records no head of its own when the ledger refuses the head or a fork is listed", async () => {
      const { archive, log, run } = setup();
      const first = log.entries[0];
      if (!first) throw new Error("no entries");
      const recorded: RecordedHead = {
        feed_id: "example-equity",
        size: "1",
        root: logRoot([
          {
            feedId: log.feed_id,
            asOf: first.as_of,
            revision: first.revision,
            merkleRoot: first.merkle_root,
          },
        ]),
        contract_id: first.contract_id,
        seen_at: "2027-01-01T00:00:00Z",
      };
      const refused = new Map<string, DeclarationLookup>([
        [log.head.contract_id, { status: "rejected", reason: "TEMPLATES_OR_INTERFACES_NOT_FOUND" }],
      ]);
      const refusedReport = await run({ ledger: ledger(refused, []), recordedHeads: [recorded] });
      expect(findings(refusedReport, "ledger")).toContainEqual(
        "fail the head: TEMPLATES_OR_INTERFACES_NOT_FOUND",
      );
      expect(refusedReport.heads).toEqual([recorded]);

      const snapshot = archive.snapshots[0] as ArchiveSnapshot;
      const fork: ListedDeclaration = {
        contract_id: "00fork",
        template_id: log.head.template_id ?? "",
        declaration: {
          ...onLedger(snapshot, log),
          history: { size: "2", root: "88".repeat(32), previous: snapshot.declaration.contract_id },
        },
      };
      const forked = await run({
        ledger: ledger(lookups(archive, log), [fork]),
        recordedHeads: [recorded],
      });
      expect(findings(forked, "ledger")).toEqual([
        expect.stringMatching(/^fail fork: active declaration 00fork/),
      ]);
      expect(forked.heads).toEqual([recorded]);
    });

    it("skips the fork check when the fetcher cannot list (route B)", async () => {
      const { archive, log, run } = setup();
      const report = await run({ ledger: ledger(lookups(archive, log)) });
      expect(report.counts.ledger.fail).toBe(0);
      expect(findings(report, "ledger")).toEqual([
        expect.stringMatching(/^skip fork check not run/),
      ]);
    });

    it("fails the covered snapshots too when the head is archived", async () => {
      const { archive, log, run } = setup();
      const archived = new Map<string, DeclarationLookup>([
        [log.head.contract_id, { status: "archived", template_id: "" }],
      ]);
      const report = await run({ ledger: ledger(archived, []) });
      expect(findings(report, "ledger")).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^fail the head is archived/),
          "fail declaration for 2026-12-31 r1 is in the head's log, but the head failed its check",
        ]),
      );
      expect(archive.snapshots).toHaveLength(2);
    });

    it("warns when the log lists a declaration as active that the ledger reports archived", async () => {
      const { archive, log, run } = setup();
      const first = archive.snapshots[0] as ArchiveSnapshot;
      const listed = log.entries.find((e) => e.contract_id === first.declaration.contract_id);
      if (!listed) throw new Error("no log entry for the first snapshot");
      listed.active = true;
      const lookupsWithArchived = lookups(archive, log);
      lookupsWithArchived.set(first.declaration.contract_id, {
        status: "archived",
        template_id: "",
      });
      const report = await run({ ledger: ledger(lookupsWithArchived, []), verbose: true });
      expect(findings(report, "ledger")).toEqual(
        expect.arrayContaining([
          "warn declaration for 2026-12-31 r1: the log lists it as active, but the ledger reports it archived",
          "pass declaration for 2026-12-31 r1 is covered by the head",
        ]),
      );
    });

    it("does not say the ledger archived a declaration it did not find", async () => {
      const { archive, log, run } = setup();
      const first = archive.snapshots[0] as ArchiveSnapshot;
      const listed = log.entries.find((e) => e.contract_id === first.declaration.contract_id);
      if (!listed) throw new Error("no log entry for the first snapshot");
      listed.active = true;
      const lookupsWithMissing = lookups(archive, log);
      lookupsWithMissing.set(first.declaration.contract_id, { status: "not_found" });
      const report = await run({ ledger: ledger(lookupsWithMissing, []), verbose: true });
      const ledgerFindings = findings(report, "ledger");
      expect(ledgerFindings).toContainEqual(
        "pass declaration for 2026-12-31 r1 is covered by the head",
      );
      expect(ledgerFindings.filter((f) => f.includes("the log lists it as active"))).toEqual([]);
    });

    it("warns when the log lists a declaration as active that the ledger check rejected", async () => {
      const { archive, log, run } = setup();
      const first = archive.snapshots[0] as ArchiveSnapshot;
      const listed = log.entries.find((e) => e.contract_id === first.declaration.contract_id);
      if (!listed) throw new Error("no log entry for the first snapshot");
      listed.active = true;
      const lookupsWithRejected = lookups(archive, log);
      lookupsWithRejected.set(first.declaration.contract_id, {
        status: "rejected",
        reason: "CONTRACT_NOT_FOUND",
      });
      const report = await run({ ledger: ledger(lookupsWithRejected, []) });
      expect(findings(report, "ledger")).toContainEqual(
        "warn declaration for 2026-12-31 r1: the log lists it as active, but the ledger check rejected it: CONTRACT_NOT_FOUND",
      );
    });

    it("fails an archived declaration whose entry is not in the head's log", async () => {
      const { archive, log, run } = setup();
      const first = archive.snapshots[0] as ArchiveSnapshot;
      first.declaration.log_index = "1";
      const report = await run({ ledger: ledger(lookups(archive, log), []) });
      expect(findings(report, "ledger")).toContainEqual(
        "fail declaration for 2026-12-31 r1 is not active and its entry is not in the head's log",
      );
    });
  });
});
