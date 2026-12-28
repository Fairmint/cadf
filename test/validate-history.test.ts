/**
 * `validateFeed` on a feed with a history log: the spec's example documents,
 * served by the consumer tests' fake publisher.
 */
import { describe, expect, it } from "vitest";
import {
  discover,
  type FetchLike,
  ItemStore,
  type JsonObject,
  selectFeed,
  syncFeed,
} from "../src/consumer/index.js";
import { canonicalize, type JsonValue } from "../src/core/canonical-json.js";
import { logLeafHash, logRoot } from "../src/core/log.js";
import type { ArchiveSnapshot, LogDocument } from "../src/core/types.js";
import { disclosureDeclarationFetcher } from "../src/validate/disclosure-fetcher.js";
import type { HttpClient } from "../src/validate/http.js";
import type {
  DeclarationFetcher,
  DeclarationLookup,
  LedgerDeclaration,
  ListedDeclaration,
} from "../src/validate/ledger.js";
import type { RecordedHead } from "../src/validate/log.js";
import { formatReport } from "../src/validate/report.js";
import { type ValidateOptions, validateFeed } from "../src/validate/validator.js";
import { BASE, equivocate, fakePublisher, resign } from "./consumer/publisher.js";
import { FakeDisclosureLedger, type SubmitBody } from "./fixtures/disclosure-ledger.js";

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
    specVersion: "0.6",
    profiles: ["equity-aggregate/0.1"],
    methodologyHash: s.methodology_sha256,
    mode: "Root",
    merkleRoot: s.declaration.merkle_root,
    items: [],
    signingKeyId: s.signing_key_id,
    revision: s.revision,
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

type Report = Awaited<ReturnType<typeof validateFeed>>;

/** The failures in `report` that `baseline`, of the unchanged feed, does not have. */
function newFailures(baseline: Report, report: Report) {
  const key = (f: Report["findings"][number]) => `${f.check} ${f.subject} ${f.message}`;
  const before = new Set(baseline.findings.filter((f) => f.status === "fail").map(key));
  return report.findings.filter((f) => f.status === "fail" && !before.has(key(f)));
}

/** `fetch` serving `null` before the items of the feed's first page. */
function nullFirstOnPage(fetch: FetchLike): FetchLike {
  return async (url, init) => {
    const res = await fetch(url, init);
    const u = new URL(url);
    const first = (u.searchParams.get("since") ?? "start") === "start";
    if (u.pathname !== "/example-equity/feed.json" || !first || res.status !== 200) return res;
    const body = JSON.parse(await res.text()) as { items: JsonValue[] };
    body.items = [null, ...body.items];
    const text = canonicalize(body);
    return { status: 200, headers: res.headers, text: async () => text };
  };
}

describe("validateFeed on a feed with a log", () => {
  it("rebuilds the log, checks each snapshot and item in it, and reports the head", async () => {
    const { log, run } = setup();
    const report = await run();
    expect(report.counts.log.fail).toBe(0);
    expect(report.counts["item.log"]).toMatchObject({ pass: 8, fail: 0 });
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

  it("fails a feed with recorded heads that discovery no longer lists, and keeps its heads", async () => {
    const { run } = setup();
    const dropped: RecordedHead = {
      feed_id: "dropped-feed",
      size: "3",
      root: "77".repeat(32),
      contract_id: "00dropped",
      seen_at: "2027-01-01T00:00:00Z",
    };
    const report = await run({ recordedHeads: [dropped] });
    expect(report.ok).toBe(false);
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        check: "log",
        subject: "dropped-feed",
        status: "fail",
        message: expect.stringMatching(/^discovery no longer lists feed dropped-feed, but 1 head/),
      }),
    );
    expect(report.heads[0]).toEqual(dropped);
    expect(report.heads.map((h) => h.feed_id)).toEqual(["dropped-feed", "example-equity"]);
    // Checking one feed by name says nothing about the others.
    const one = await run({ recordedHeads: [dropped], feedId: "example-equity" });
    expect(one.findings.filter((f) => f.subject === "dropped-feed")).toEqual([]);
    expect(one.heads[0]).toEqual(dropped);
  });

  describe("a discovery document a consumer refuses", () => {
    /** A head of the log's first entry, which the log extends. */
    function firstHead(log: LogDocument): RecordedHead {
      const e = log.entries[0];
      if (!e) throw new Error("no entries");
      return {
        feed_id: log.feed_id,
        size: "1",
        root: logLeafHash({
          feedId: log.feed_id,
          asOf: e.as_of,
          revision: e.revision,
          merkleRoot: e.merkle_root,
        }),
        contract_id: e.contract_id,
        seen_at: "2027-01-01T00:00:00Z",
      };
    }

    it("checks a feed listed twice once, as first listed, and records no head of it", async () => {
      const { publisher, log, run } = setup();
      const recorded = firstHead(log);
      const discovery = publisher.model.discovery as { feeds: JsonObject[] };
      const real = discovery.feeds[0] as JsonObject;
      const empty = `${BASE}/empty`;
      const elsewhere: JsonObject = {
        ...real,
        feed_url: `${empty}/feed.json`,
        atom_url: `${empty}/feed.atom`,
        archive_url_template: `${empty}/archive/{as_of}`,
        log_url: `${empty}/log`,
      };
      discovery.feeds = [elsewhere, real];
      const report = await run({ recordedHeads: [recorded] });
      expect(findings(report, "discovery")).toContain("fail feed example-equity is listed twice");
      expect(findings(report, "log")).toContainEqual(expect.stringMatching(/^fail HTTP 404/));
      expect(publisher.log.some((l) => l.startsWith("/example-equity/"))).toBe(false);
      expect(report.heads).toEqual([recorded]);

      // The listing with the log first: it is checked, its head still withheld, and the
      // second listing not checked at all (its unparsable URL is not reported).
      const notAUrl = "https://[not-a-host]/feed.atom";
      discovery.feeds = [real, { ...elsewhere, atom_url: notAUrl }];
      publisher.log.length = 0;
      const again = await run({ recordedHeads: [recorded] });
      expect(findings(again, "discovery")).toContain("fail feed example-equity is listed twice");
      expect(findings(again, "discovery").filter((f) => f.includes(notAUrl))).toEqual([]);
      expect(findings(again, "log").filter((f) => f.startsWith("fail"))).toEqual([]);
      expect(publisher.log.some((l) => l.startsWith("/empty/"))).toBe(false);
      expect(again.heads).toEqual([recorded]);
    });

    it("records no head of any feed when another feed is listed twice", async () => {
      const { publisher, run } = setup();
      const discovery = publisher.model.discovery as { feeds: JsonObject[] };
      const real = discovery.feeds[0] as JsonObject;
      const other: JsonObject = {
        ...real,
        feed_id: "other-feed",
        feed_url: `${BASE}/other/feed.json`,
        atom_url: `${BASE}/other/feed.atom`,
        archive_url_template: `${BASE}/other/archive/{as_of}`,
        log_url: `${BASE}/other/log`,
      };
      discovery.feeds = [real, other, other];
      for (const report of [await run(), await run({ feedId: "example-equity" })]) {
        expect(findings(report, "discovery")).toContain("fail feed other-feed is listed twice");
        // Only the other feed's log fails (it serves none); example-equity's passes.
        const logFailures = report.findings.filter((f) => f.check === "log" && f.status === "fail");
        expect(logFailures.every((f) => f.subject === `${BASE}/other/log`)).toBe(true);
        expect(report.heads).toEqual([]);
      }
    });

    it("records no head when a key id is listed twice", async () => {
      const { publisher, run } = setup();
      const discovery = publisher.model.discovery as { signing_keys: JsonObject[] };
      discovery.signing_keys = [...discovery.signing_keys, ...discovery.signing_keys];
      const report = await run();
      expect(report.ok).toBe(false);
      expect(findings(report, "keys")).toContain("fail key id listed twice in discovery");
      expect(findings(report, "log").filter((f) => f.startsWith("fail"))).toEqual([]);
      expect(report.heads).toEqual([]);
    });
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

    it("records it when a page serves an entry that is not an object", async () => {
      const publisher = fakePublisher();
      const baseline = await validateFeed({
        baseUrl: BASE,
        http: httpOver(publisher.fetch),
        since: "start",
      });
      const report = await validateFeed({
        baseUrl: BASE,
        http: httpOver(nullFirstOnPage(publisher.fetch)),
        since: "start",
      });
      const added = newFailures(baseline, report);
      expect(added.map((f) => f.check)).toEqual(
        expect.arrayContaining(["feed.schema", "item.schema"]),
      );
      expect(added.filter((f) => !`${f.subject} ${f.message}`.includes("items/0"))).toEqual([]);
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it though an item whose own checks pass does not bind", async () => {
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
        expect.stringMatching(
          /^fail declaration 00(ab)+ is not in the archive for 2027-01-01T00:00:00Z/,
        ),
      );
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("checks each item of a page on its own when one fails the schema", async () => {
      const { publisher, run } = setup();
      const [first, second, ...rest] = publisher.model.items;
      if (!first || !second) throw new Error("no items");
      const { signature: _, ...unsigned } = second;
      const badId = String(second.item_id);
      const evidence = first.evidence as JsonObject;
      const anchor = evidence.anchor as JsonObject;
      const elsewhere = await resign({
        ...first,
        evidence: { ...evidence, anchor: { ...anchor, contract_id: `00${"ab".repeat(32)}` } },
      });
      const schemaFailures = (report: Awaited<ReturnType<typeof run>>) => [
        ...findings(report, "feed.schema").filter((f) => f.includes(badId)),
        ...report.findings
          .filter((f) => f.check === "item.schema" && f.subject === badId)
          .map((f) => f.status),
      ];

      publisher.model.items = [first, unsigned, ...rest];
      const report = await run();
      expect(schemaFailures(report)).toContainEqual(
        `fail items/1 (${badId}) is not a valid served item`,
      );
      expect(schemaFailures(report)).toContain("fail");
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
      // It is part of the latest snapshot and the newest page served it: not missing.
      const lacks = findings(report, "feed.paging").filter((f) => f.includes("newest page lacks"));
      expect(lacks.length).toBeGreaterThan(0);
      expect(lacks.filter((f) => f.includes(badId))).toEqual([]);

      // Next to a validly signed item that does not bind, on the newest page: that item is
      // still checked, and the head is recorded all the same.
      publisher.model.items = [elsewhere, unsigned, ...rest];
      const unbound = await run();
      expect(schemaFailures(unbound)).toContain("fail");
      expect(
        unbound.findings.filter((f) => f.check === "declaration" && f.subject === first.item_id),
      ).toContainEqual(
        expect.objectContaining({
          status: "fail",
          message: expect.stringMatching(/^declaration 00(ab)+ is not in the archive/),
        }),
      );
      expect(unbound.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("counts an invalid item alone on a page as served, for every paging rule", async () => {
      const unsigned = (x: JsonObject): JsonObject => {
        const { signature: _, ...rest } = x;
        return rest;
      };
      const pagingProblems = (report: Awaited<ReturnType<ReturnType<typeof setup>["run"]>>) =>
        report.findings.filter((f) => f.check === "feed.paging" && f.status !== "pass");

      // Alone on the newest page, on a later page, and on the has_more:false page.
      const a = setup();
      a.publisher.model.pageSize = 1;
      const last = a.publisher.model.items.length - 1;
      a.publisher.model.items = a.publisher.model.items.map((x, i) =>
        i === 0 || i === 2 || i === last ? unsigned(x) : x,
      );
      expect(pagingProblems(await a.run())).toEqual([]);

      // Alone on the page after a has_more:false page: that page promised the end.
      const b = setup();
      const size = b.publisher.model.items.length;
      const extra = unsigned(b.publisher.model.items[0] as JsonObject);
      const fetch: FetchLike = async (url, init) => {
        const res = await b.publisher.fetch(url, init);
        if (url !== `${BASE}/example-equity/feed.json?since=i${size}`) return res;
        const page = { ...JSON.parse(await res.text()), next: `i${size + 1}`, items: [extra] };
        return { ...res, text: async () => JSON.stringify(page) };
      };
      const report = await b.run({ http: httpOver(fetch) });
      expect(pagingProblems(report).map((f) => f.message)).toContainEqual(
        expect.stringMatching(/said has_more false, but polling its next returned 1 item\(s\)$/),
      );
    });

    it("stops at 1,000 items that are not valid", async () => {
      const { publisher, run } = setup();
      publisher.model.pageSize = 5_000;
      const junk = Array.from({ length: 3_000 }, () => ({ value: "1" }));
      publisher.model.items = [...publisher.model.items, ...junk];
      const report = await run();
      expect(report.ok).toBe(false);
      const refused = findings(report, "feed.schema");
      expect(refused).toContainEqual(
        expect.stringMatching(/not read further: 1000 items are not valid$/),
      );
      // Once in the newest page, once in the walk from the start.
      const named = refused.filter((f) => f.includes("is not a valid served item"));
      expect(named).toHaveLength(2 * 1000);
    });

    it("names each item with no item_id by its place, never two by one id", async () => {
      const { publisher, run } = setup();
      publisher.model.items = [...publisher.model.items, { value: "1" }, { value: "2" }];
      const report = await run();
      expect(findings(report, "feed.schema")).toContainEqual(
        expect.stringMatching(/^fail items\/1 \(no item_id\) is not a valid served item$/),
      );
      expect(findings(report, "item.id").filter((f) => f.includes("share this id"))).toEqual([]);
      // Each is named by its place on the page that served it.
      const size = publisher.model.pageSize;
      const places = [2, 1].map((back) => {
        const at = publisher.model.items.length - back;
        const from = at - (at % size);
        return `${BASE}/example-equity/feed.json?since=i${from}#items/${at - from}`;
      });
      expect(
        report.findings.filter((f) => f.check === "item.schema").map((f) => f.subject),
      ).toEqual(expect.arrayContaining(places));
    });

    it("finds an item that fails its schema in the Atom feed of the newest page", async () => {
      const { publisher, run } = setup();
      const [first, second, ...rest] = publisher.model.items;
      if (!first || !second) throw new Error("no items");
      const { signature: _, ...unsigned } = second;
      publisher.model.items = [first, unsigned, ...rest];
      const entries = [first, second].map((i) => `<entry><id>${String(i.item_id)}</id></entry>`);
      const atom = `<feed xmlns="http://www.w3.org/2005/Atom">${entries.join("")}</feed>`;
      const fetch: FetchLike = async (url, init) =>
        url === `${BASE}/example-equity/feed.atom`
          ? { status: 200, headers: { get: () => null }, text: async () => atom }
          : publisher.fetch(url, init);
      const report = await run({ http: httpOver(fetch), verbose: true });
      expect(findings(report, "feed.atom")).toEqual(["pass 2 entries match feed.json"]);
    });

    it("warns of an Atom entry the newest page did not serve", async () => {
      const { publisher, run } = setup();
      const [first, second] = publisher.model.items;
      if (!first || !second) throw new Error("no items");
      const ids = [first.item_id, second.item_id, "example-equity:not-served"];
      const entries = ids.map((id) => `<entry><id>${String(id)}</id></entry>`);
      const atom = `<feed xmlns="http://www.w3.org/2005/Atom">${entries.join("")}</feed>`;
      const fetch: FetchLike = async (url, init) =>
        url === `${BASE}/example-equity/feed.atom`
          ? { status: 200, headers: { get: () => null }, text: async () => atom }
          : publisher.fetch(url, init);
      const report = await run({ http: httpOver(fetch) });
      expect(findings(report, "feed.atom")).toEqual([
        "warn entry example-equity:not-served is not an item of feed.json",
      ]);
    });

    it("records it though a feed page cannot be read", async () => {
      // The newest page, or a later page of the walk.
      for (const failing of ["feed.json", "feed.json?since=i2"]) {
        const { publisher, run } = setup();
        const fetch: FetchLike = (url, init) =>
          url === `${BASE}/example-equity/${failing}`
            ? Promise.resolve(new Response("", { status: 500 }))
            : publisher.fetch(url, init);
        const report = await run({ http: httpOver(fetch) });
        expect(findings(report, "feed.schema")).toContainEqual("fail HTTP 500, expected 200");
        expect(report.heads.map((h) => h.size)).toEqual(["2"]);
      }
    });

    it("records it though a feed page's envelope is not discovery's", async () => {
      const cases: [Record<string, string>, RegExp][] = [
        [{ network: "mainnet" }, /^fail network mainnet is not discovery's devnet$/],
        [{ spec_version: "0.1" }, /^fail schema: \$\.spec_version /],
      ];
      expect((await setup().run()).heads).not.toEqual([]);
      for (const [over, finding] of cases) {
        for (const page of ["feed.json", "feed.json?since=i2"]) {
          const { publisher, run } = setup();
          const fetch: FetchLike = async (url, init) => {
            const res = await publisher.fetch(url, init);
            if (url !== `${BASE}/example-equity/${page}` || res.status !== 200) return res;
            const body = JSON.stringify({ ...JSON.parse(await res.text()), ...over });
            return { ...res, text: async () => body };
          };
          const report = await run({ http: httpOver(fetch) });
          expect(findings(report, "feed.schema")).toContainEqual(expect.stringMatching(finding));
          expect(report.heads.map((h) => h.size)).toEqual(["2"]);
        }
      }
    });

    it("records it when items citing one unreadable methodology also do not bind", async () => {
      const { publisher, run } = setup();
      const [a, b, ...rest] = publisher.model.items;
      if (!a || !b) throw new Error("no items");
      publisher.model.items = [await equivocate(a, "1"), await equivocate(b, "2"), ...rest];
      publisher.model.failPaths.add("/methodology/example-equity-0.1");
      const report = await run();
      expect(findings(report, "methodology")).toContainEqual(
        expect.stringMatching(/^fail HTTP 500/),
      );
      for (const id of [a.item_id, b.item_id])
        expect(
          report.findings.filter((f) => f.subject === id && f.check === "declaration"),
        ).toContainEqual(expect.objectContaining({ status: "fail" }));
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it though a log entry of a date checked is not in its archive", async () => {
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
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it though a snapshot fails", async () => {
      const { archive, run } = setup();
      const first = archive.snapshots[0] as unknown as { log_proof: Record<string, unknown> };
      first.log_proof = { ...first.log_proof, head_root: "33".repeat(32) };
      const report = await run();
      expect(findings(report, "log")).toContainEqual(expect.stringMatching(/^fail log_proof/));
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it though a snapshot fails only its revision chain", async () => {
      const { archive, run } = setup();
      const second = archive.snapshots[1] as ArchiveSnapshot;
      second.declaration.supersedes = `00${"cd".repeat(32)}`;
      const report = await run();
      expect(findings(report, "archive")).toContainEqual(
        expect.stringMatching(/^fail supersedes 00(cd)+, expected revision 1's/),
      );
      expect(report.counts.declaration.fail).toBe(0);
      expect(report.counts["item.log"].fail).toBe(0);
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it though the archive names another as_of or feed", async () => {
      const dated = setup();
      dated.publisher.model.archive.as_of = "2026-12-31T00:00:00Z";
      const datedReport = await dated.run();
      expect(findings(datedReport, "archive")).toContainEqual(
        expect.stringMatching(/^fail as_of 2026-12-31T00:00:00Z is not /),
      );
      expect(datedReport.heads.map((h) => h.size)).toEqual(["2"]);

      const other = setup();
      other.publisher.model.archive.feed_id = "other-feed";
      const otherReport = await other.run();
      expect(findings(otherReport, "archive")).toContainEqual(
        "fail feed_id other-feed is not example-equity",
      );
      expect(otherReport.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it though an archive asked for cannot be read", async () => {
      const { run } = setup();
      const report = await run({ asOfs: ["2026-12-31T00:00:00Z"] });
      expect(findings(report, "archive")).toContainEqual(
        expect.stringMatching(/^fail HTTP 404, expected 200/),
      );
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("checks every archived copy of an item against its own snapshot", async () => {
      // Two different copies in one snapshot: the second is checked too.
      const twice = setup();
      const first = twice.archive.snapshots[0] as ArchiveSnapshot;
      const original = first.items[0] as unknown as JsonObject;
      const copy = (await equivocate(original, "1")) as unknown as (typeof first.items)[number];
      first.items.push(copy);
      const twiceReport = await twice.run();
      expect(
        twiceReport.findings.filter(
          (f) =>
            f.check === "declaration" && f.subject.startsWith(`${original.item_id} (the copy at`),
        ),
      ).toContainEqual(
        expect.objectContaining({
          status: "fail",
          message: expect.stringMatching(/differs from the archived item with the same id/),
        }),
      );
      expect(twiceReport.heads.map((h) => h.size)).toEqual(["2"]);

      // The feed serves a copy with a bad signature, the archive another whose own checks pass
      // but whose anchor is not its declaration's: both fail, and the log still verifies.
      const split = setup();
      const [bad, ...rest] = split.publisher.model.items;
      if (!bad) throw new Error("no items");
      split.publisher.model.items = [{ ...bad, value: "1" }, ...rest];
      const snapshot = split.archive.snapshots[0] as ArchiveSnapshot;
      const index = snapshot.items.findIndex((i) => i.item_id === bad.item_id);
      const archived = snapshot.items[index] as unknown as JsonObject;
      const evidence = archived.evidence as JsonObject;
      const anchor = evidence.anchor as JsonObject;
      snapshot.items[index] = (await resign({
        ...archived,
        evidence: { ...evidence, anchor: { ...anchor, record_time: "2027-01-01T00:31:41Z" } },
      })) as unknown as (typeof snapshot.items)[number];
      const splitReport = await split.run();
      expect(splitReport.findings).toContainEqual(
        expect.objectContaining({ check: "item.signature", subject: bad.item_id, status: "fail" }),
      );
      const copyFindings = splitReport.findings.filter((f) =>
        f.subject.startsWith(`${bad.item_id} (the copy at`),
      );
      expect(copyFindings.map((f) => `${f.check} ${f.status} ${f.message}`)).toEqual([
        "declaration fail anchor update_id, record_time or mode differs from the declaration",
      ]);
      expect(splitReport.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("checks the feed's own copy when a feed listed before serves its item id", async () => {
      // The decoy serves the archived copy (other bytes), or the feed's own copy (the same bytes).
      for (const decoyServes of ["archived", "own"] as const) {
        const { publisher, log, run } = setup();
        const [first, ...rest] = publisher.model.items;
        if (!first) throw new Error("no items");
        const evidence = first.evidence as JsonObject;
        const anchor = evidence.anchor as JsonObject;
        // Its own checks pass; its anchor names a declaration the archive does not hold.
        const own = await resign({
          ...first,
          evidence: { ...evidence, anchor: { ...anchor, contract_id: `00${"ab".repeat(32)}` } },
        });
        publisher.model.items = [own, ...rest];
        const discovery = publisher.model.discovery as { feeds: Record<string, unknown>[] };
        const decoy: Record<string, unknown> = {
          ...discovery.feeds[0],
          feed_id: "decoy-feed",
          feed_url: `${BASE}/decoy-feed/feed.json`,
          atom_url: `${BASE}/decoy-feed/feed.atom`,
          archive_url_template: `${BASE}/decoy-feed/archive/{as_of}`,
          log_url: `${BASE}/decoy-feed/log`,
        };
        discovery.feeds.unshift(decoy);
        publisher.model.raw.set(
          "/decoy-feed/feed.json",
          JSON.stringify({
            spec_version: "0.6",
            feed_id: "decoy-feed",
            publisher: { ...log.publisher, signing_key_id: "cadf-test-vector-key-0" },
            network: "devnet",
            generated_at: "2027-01-01T00:32:00Z",
            next: "end",
            has_more: false,
            items: [decoyServes === "own" ? own : first],
          }),
        );
        const report = await run();
        expect(
          report.findings.filter(
            (f) => f.subject === first.item_id && f.check === "declaration" && f.status === "fail",
          ),
        ).toContainEqual(
          expect.objectContaining({
            message: expect.stringMatching(/^declaration 00(ab)+ is not in the archive/),
          }),
        );
        expect(report.heads.map((h) => h.size)).toEqual(["2"]);
      }
    });

    it("records it when another archived copy fails only its methodology and does not bind", async () => {
      const { publisher, archive, run } = setup();
      publisher.model.failPaths.add("/methodology/example-equity-0.1");
      const snapshot = archive.snapshots[0] as ArchiveSnapshot;
      const index = snapshot.items.findIndex((i) =>
        publisher.model.items.some((p) => p.item_id === i.item_id),
      );
      const archived = snapshot.items[index] as unknown as JsonObject;
      const evidence = archived.evidence as JsonObject;
      const anchor = evidence.anchor as JsonObject;
      // Signed and in the root, but not its declaration's anchor: the feed serves the original.
      snapshot.items[index] = (await resign({
        ...archived,
        evidence: { ...evidence, anchor: { ...anchor, record_time: "2027-01-01T00:31:41Z" } },
      })) as unknown as (typeof snapshot.items)[number];
      const report = await run();
      const copy = report.findings.filter((f) =>
        f.subject.startsWith(`${archived.item_id} (the copy at`),
      );
      expect(copy.map((f) => `${f.check} ${f.status} ${f.message}`)).toEqual([
        "declaration fail anchor update_id, record_time or mode differs from the declaration",
        expect.stringMatching(/^item\.methodology skip methodology .* could not be read$/),
      ]);
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it though the archive of a logged date cannot be read", async () => {
      for (const serve of [
        (p: ReturnType<typeof setup>["publisher"]) =>
          p.model.failPaths.add("/example-equity/archive/2027-01-01T00:00:00Z"),
        (p: ReturnType<typeof setup>["publisher"]) =>
          p.model.raw.set("/example-equity/archive/2027-01-01T00:00:00Z", "{}"),
      ]) {
        const { publisher, run } = setup();
        // Every item fails its own checks, and the log still verifies.
        publisher.model.failPaths.add("/methodology/example-equity-0.1");
        serve(publisher);
        const report = await run();
        expect(findings(report, "archive")).toContainEqual(expect.stringMatching(/^fail /));
        expect(findings(report, "log")).toContainEqual(
          expect.stringMatching(/^fail log entry 0 \(00[0-9a-f]+\) is not in the archive/),
        );
        expect(report.heads.map((h) => h.size)).toEqual(["2"]);
      }
    });

    it("records it when an archive read only for an item with a made-up date cannot be read", async () => {
      const { publisher, run } = setup();
      const [forged, ...rest] = publisher.model.items;
      if (!forged) throw new Error("no items");
      publisher.model.items = [{ ...forged, as_of: "2026-12-31T00:00:00Z" }, ...rest];
      const report = await run();
      expect(findings(report, "archive")).toContainEqual(
        expect.stringMatching(/^fail HTTP 404, expected 200/),
      );
      expect(report.heads.map((h) => h.size)).toEqual(["2"]);
    });

    it("records it whatever fails in another feed", async () => {
      const { publisher, run } = setup();
      const discovery = publisher.model.discovery as { feeds: Record<string, unknown>[] };
      const other: Record<string, unknown> = {
        ...discovery.feeds[0],
        feed_id: "other-feed",
        log_url: `${BASE}/other-feed/log`,
      };
      discovery.feeds.push(other);
      const otherHead: RecordedHead = {
        feed_id: "other-feed",
        size: "1",
        root: "77".repeat(32),
        contract_id: "00other",
        seen_at: "2027-01-01T00:00:00Z",
      };
      const report = await run({ recordedHeads: [otherHead] });
      // The other feed serves no log: its recorded head is kept.
      expect(findings(report, "log")).toContainEqual(expect.stringMatching(/^fail HTTP 404/));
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
    expect(report.counts["item.log"]).toMatchObject({ pass: 8, fail: 0 });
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
            signatories: [log.publisher.party_id],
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
          "pass the head is the one active declaration of the feed that the reading party sees",
          "pass declaration for 2027-01-01T00:00:00Z r1 is covered by the head",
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

    it("fails a second active declaration, even an earlier one of the head's log", async () => {
      const { archive, log, run } = setup();
      const first = archive.snapshots[0] as ArchiveSnapshot;
      const earlier: ListedDeclaration = {
        contract_id: first.declaration.contract_id,
        template_id: log.head.template_id ?? "",
        declaration: onLedger(first, log),
      };
      const report = await run({ ledger: ledger(lookups(archive, log), [earlier]) });
      expect(findings(report, "ledger")).toContainEqual(
        `fail active declaration ${first.declaration.contract_id} (log entry 0) is not the head ${log.head.contract_id}; a feed has one active declaration`,
      );
      expect(report.heads).toEqual([]);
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

    it("does not record the head when an archived declaration is not a prefix of the head's log (route A)", async () => {
      const { archive, log, run } = setup();
      const first = archive.snapshots[0] as ArchiveSnapshot;
      const read = lookups(archive, log);
      read.set(first.declaration.contract_id, {
        status: "archived",
        template_id: log.head.template_id ?? "",
        signatories: [log.publisher.party_id],
        declaration: {
          ...onLedger(first, log),
          history: { size: "1", root: "88".repeat(32), previous: null },
        },
      });
      const report = await run({ ledger: { ...ledger(read, []), readsArchived: true } });
      expect(report.ok).toBe(false);
      expect(findings(report, "ledger")).toContainEqual(
        expect.stringMatching(/^fail .*its history \(log size 1, root (88)+\) is not a prefix/),
      );
      expect(report.heads).toEqual([]);
    });

    it("keeps each feed's declarations apart when another feed's archive serves the same snapshot", async () => {
      const { publisher, archive, log, run } = setup();
      const discovery = publisher.model.discovery as { feeds: Record<string, unknown>[] };
      const other: Record<string, unknown> = {
        ...discovery.feeds[0],
        feed_id: "other-feed",
        feed_url: `${BASE}/other-feed/feed.json`,
        atom_url: `${BASE}/other-feed/feed.atom`,
        archive_url_template: `${BASE}/other-feed/archive/{as_of}`,
        log_url: `${BASE}/other-feed/log`,
      };
      discovery.feeds.push(other);
      // The other feed serves example-equity's archive as its own.
      publisher.model.raw.set(
        "/other-feed/archive/2027-01-01T00:00:00Z",
        JSON.stringify({ ...publisher.model.archive, feed_id: "other-feed" }),
      );
      const first = archive.snapshots[0] as ArchiveSnapshot;
      const read = lookups(archive, log);
      read.set(first.declaration.contract_id, {
        status: "archived",
        template_id: log.head.template_id ?? "",
        signatories: [log.publisher.party_id],
        declaration: {
          ...onLedger(first, log),
          history: { size: "1", root: "88".repeat(32), previous: null },
        },
      });
      const report = await run({
        ledger: { ...ledger(read, []), readsArchived: true },
        asOfs: ["2027-01-01T00:00:00Z"],
      });
      // Its items are not its own, and example-equity's archived declaration is still
      // checked under example-equity, where it fails.
      expect(findings(report, "archive")).toContainEqual(
        expect.stringMatching(/ has feed_id example-equity, not other-feed$/),
      );
      expect(findings(report, "ledger")).toContainEqual(
        expect.stringMatching(/^fail .*its history \(log size 1, root (88)+\) is not a prefix/),
      );
      expect(report.heads).toEqual([]);
    });

    // Route A reports the old head archived; route B (disclosure) only knows the ledger refused the check.
    const oldHeadAnswers: [string, DeclarationLookup][] = [
      ["archived (route A)", { status: "archived", template_id: "" }],
      [
        "refused (route B)",
        {
          status: "rejected",
          reason: "the ledger refused the check (LOCAL_VERDICT_INACTIVE_CONTRACTS)",
        },
      ],
    ];

    it.each(oldHeadAnswers)(
      "checks the archives read against a log read again after its head moved, the old head %s",
      async (_, oldHead) => {
        const { publisher, archive, log, run } = setup();
        const moved = structuredClone(log);
        const newHead = `00${"cd".repeat(32)}`;
        const newRoot = "99".repeat(32);
        for (const e of moved.entries) e.active = false;
        moved.entries.push({
          log_index: "2",
          as_of: "2027-01-01T00:00:00Z",
          revision: "3",
          merkle_root: newRoot,
          contract_id: newHead,
          active: true,
        });
        moved.head = {
          ...moved.head,
          contract_id: newHead,
          merkle_root: newRoot,
          history: {
            size: "3",
            root: logRoot(
              moved.entries.map((e) => ({
                feedId: moved.feed_id,
                asOf: e.as_of,
                revision: e.revision,
                merkleRoot: e.merkle_root,
              })),
            ),
            previous: log.head.contract_id,
          },
        };
        const head = archive.snapshots[1] as ArchiveSnapshot;
        const read = new Map<string, DeclarationLookup>([
          [
            newHead,
            {
              status: "active",
              template_id: moved.head.template_id ?? null,
              signatories: [log.publisher.party_id],
              declaration: {
                ...onLedger(head, log),
                merkleRoot: newRoot,
                revision: "3",
                supersedes: head.declaration.contract_id,
                history: moved.head.history,
              },
            },
          ],
        ]);
        const fetcher: DeclarationFetcher = {
          async fetchDeclaration(contractId) {
            if (contractId === log.head.contract_id) {
              publisher.model.log = moved as unknown as JsonObject;
              return oldHead;
            }
            return read.get(contractId) ?? { status: "not_found" };
          },
        };
        const report = await run({ ledger: fetcher, verbose: true });
        expect(findings(report, "log")).toEqual(
          expect.arrayContaining([
            "pass read again after its head moved, the log of example-equity extends the one read first",
            `fail log entry 2 (${newHead}) is not in the archive`,
          ]),
        );
        expect(findings(report, "ledger")).toContainEqual(
          "pass the head of example-equity is active and holds the log's root and size",
        );
        expect(report.heads).toEqual([]);
      },
    );

    it("follows the feed's advance during a disclosure check (route B) to the new head", async () => {
      const { publisher, archive, log, run } = setup();
      const moved = structuredClone(log);
      const newHead = `00${"ef".repeat(32)}`;
      const newRoot = "99".repeat(32);
      for (const e of moved.entries) e.active = false;
      const added = {
        as_of: "2027-01-01T00:00:00Z",
        revision: "3",
        merkle_root: newRoot,
      };
      moved.entries.push({ log_index: "2", ...added, contract_id: newHead, active: true });
      const history = {
        size: "3",
        root: logRoot(
          moved.entries.map((e) => ({
            feedId: moved.feed_id,
            asOf: e.as_of,
            revision: e.revision,
            merkleRoot: e.merkle_root,
          })),
        ),
        previous: log.head.contract_id,
      };
      const newBlob = "aWxsdXN0cmF0aXZlIGJsb2IgcjM=";
      moved.head = {
        ...moved.head,
        contract_id: newHead,
        merkle_root: newRoot,
        created_event_blob: newBlob,
        history,
      };
      // A participant that hosts the checker, holds the old head and, once the publisher has
      // advanced, refuses it as inactive (LOCAL_VERDICT_INACTIVE_CONTRACTS) and holds the new one.
      const participant = new FakeDisclosureLedger();
      const checker = `example-checker::1220${"cd".repeat(32)}`;
      participant.hosted.add(checker);
      const served = archive.snapshots[1] as ArchiveSnapshot;
      const contract = (blob: string, declaration: LedgerDeclaration) => ({
        blob,
        templateId: log.head.template_id as string,
        synchronizerId: log.head.synchronizer_id as string,
        active: true,
        declaration,
      });
      participant.contracts.set(
        log.head.contract_id,
        contract(log.head.created_event_blob as string, onLedger(served, log)),
      );
      participant.contracts.set(
        newHead,
        contract(newBlob, {
          ...onLedger(served, log),
          merkleRoot: newRoot,
          revision: "3",
          supersedes: served.declaration.contract_id,
          history,
        }),
      );
      const checked: string[] = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const cid = (JSON.parse(String(init?.body)) as SubmitBody).commands.commands[0]
          ?.ExerciseCommand?.contractId;
        if (cid) checked.push(cid);
        if (cid === log.head.contract_id) {
          publisher.model.log = moved as unknown as JsonObject;
          const old = participant.contracts.get(cid);
          if (old) old.active = false;
        }
        return participant.fetch(input, init);
      }) as typeof fetch;
      const fetcher = disclosureDeclarationFetcher({
        url: "http://ledger.invalid/",
        checker,
        fetchImpl,
        commandId: () => "cadf-check-test",
      });
      const report = await run({ ledger: fetcher, verbose: true });
      // The old head was refused (the served synchronizer, then without it), then the new one passed.
      expect(checked).toEqual([log.head.contract_id, log.head.contract_id, newHead]);
      expect(findings(report, "log")).toContainEqual(
        "pass read again after its head moved, the log of example-equity extends the one read first",
      );
      expect(findings(report, "ledger")).toContainEqual(
        "pass the head of example-equity is active and holds the log's root and size",
      );
      expect(findings(report, "ledger").filter((f) => f.startsWith("fail the head"))).toEqual([]);
      // Both snapshots read are now covered by the new head's log.
      expect(report.snapshots.map((a) => [a.revision, a.anchored, a.via])).toEqual([
        ["1", "anchored", "log"],
        ["2", "anchored", "log"],
      ]);
    });

    it("keeps the failure when a refused head is still the log's head after reading it again (route B)", async () => {
      const { archive, log, run } = setup();
      const refused = new Map<string, DeclarationLookup>([
        [log.head.contract_id, { status: "rejected", reason: "the ledger refused the check" }],
      ]);
      const report = await run({ ledger: ledger(refused), verbose: true });
      expect(findings(report, "ledger")).toContainEqual(
        "fail the head: the ledger refused the check",
      );
      expect(findings(report, "log").filter((f) => f.includes("read again"))).toEqual([]);
      expect(archive.snapshots).toHaveLength(2);
      expect(report.heads).toEqual([]);
    });

    describe("anchored on Canton, per snapshot", () => {
      const anchors = (r: Report) =>
        r.snapshots.map((a) => [a.as_of, a.revision, a.anchored, a.via ?? null]);

      it("is unchecked without --ledger", async () => {
        const { run } = setup();
        const report = await run();
        expect(report.snapshots.map((a) => a.anchored)).toEqual(["unchecked", "unchecked"]);
        expect(report.snapshots[0]?.detail).toMatch(/--ledger/);
        expect(formatReport(report)).toContain("COULDN'T CHECK");
      });

      it("anchors the head through its declaration and an archived snapshot through the head's log", async () => {
        const { archive, log, run } = setup();
        const report = await run({ ledger: ledger(lookups(archive, log), []) });
        expect(anchors(report)).toEqual([
          ["2027-01-01T00:00:00Z", "1", "anchored", "log"],
          ["2027-01-01T00:00:00Z", "2", "anchored", "declaration"],
        ]);
        expect(report.snapshots.map((a) => a.contract_id)).toEqual(
          archive.snapshots.map((x) => x.declaration.contract_id),
        );
        expect(formatReport(report)).toMatch(
          /ANCHORED +example-equity 2027-01-01T00:00:00Z r1: .*history log/,
        );
      });

      it("does not anchor a snapshot whose entry is not in the head's log, nor any when the head failed", async () => {
        const { archive, log, run } = setup();
        misplace(archive.snapshots[0] as ArchiveSnapshot);
        const report = await run({ ledger: ledger(lookups(archive, log), []) });
        expect(anchors(report)).toEqual([
          ["2027-01-01T00:00:00Z", "1", "not_anchored", null],
          ["2027-01-01T00:00:00Z", "2", "anchored", "declaration"],
        ]);
        expect(formatReport(report)).toContain("NOT ANCHORED");

        const gone = setup();
        const archived = new Map<string, DeclarationLookup>([
          [gone.log.head.contract_id, { status: "archived", template_id: "" }],
        ]);
        const failed = await gone.run({ ledger: ledger(archived, []) });
        expect(failed.snapshots.map((a) => a.anchored)).toEqual(["not_anchored", "not_anchored"]);
      });

      it("couldn't check when the head is not checkable by this route", async () => {
        const { log, run } = setup();
        const unvetted = new Map<string, DeclarationLookup>([
          [log.head.contract_id, { status: "uncheckable", reason: "package not vetted" }],
        ]);
        const report = await run({ ledger: ledger(unvetted) });
        expect(report.snapshots.map((a) => a.anchored)).toEqual(["unchecked", "unchecked"]);
        expect(report.snapshots[0]?.detail).toContain("package not vetted");
      });

      it("anchors a covered snapshot through the log when its own lookup throws (route A)", async () => {
        const { archive, log, run } = setup();
        const first = (archive.snapshots[0] as ArchiveSnapshot).declaration.contract_id;
        const base = ledger(lookups(archive, log), []);
        const report = await run({
          ledger: {
            ...base,
            readsArchived: true,
            async fetchDeclaration(contractId, context) {
              if (contractId === first) throw new Error("connection reset");
              return base.fetchDeclaration(contractId, context);
            },
          },
        });
        expect(anchors(report)).toEqual([
          ["2027-01-01T00:00:00Z", "1", "anchored", "log"],
          ["2027-01-01T00:00:00Z", "2", "anchored", "declaration"],
        ]);
        expect(report.findings).toContainEqual(
          expect.objectContaining({
            subject: first,
            status: "fail",
            message: "ledger lookup failed: connection reset",
          }),
        );
      });

      it("does not call the head's own snapshot not the head when the head check fails", async () => {
        const { archive, log, run } = setup();
        const headSnap = archive.snapshots.find(
          (s) => (s as ArchiveSnapshot).declaration.contract_id === log.head.contract_id,
        ) as ArchiveSnapshot | undefined;
        if (!headSnap) throw new Error("no snapshot for the head");
        const read = lookups(archive, log);
        const declared = onLedger(headSnap, log);
        declared.merkleRoot = "f".repeat(64);
        read.set(log.head.contract_id, {
          status: "active",
          template_id: log.head.template_id ?? null,
          signatories: [log.publisher.party_id],
          declaration: declared,
        });
        const report = await run({ ledger: ledger(read, []) });
        const ledgerFindings = findings(report, "ledger").join("\n");
        expect(ledgerFindings).not.toMatch(/is not the head/);
        expect(ledgerFindings).toMatch(/wrong root/);
        expect(report.snapshots.find((s) => s.contract_id === log.head.contract_id)?.anchored).toBe(
          "not_anchored",
        );
      });

      it("fails a snapshot whose own declaration is still active beside the head", async () => {
        const { archive, log, run } = setup();
        const first = archive.snapshots[0] as ArchiveSnapshot;
        const listed = log.entries.find((e) => e.contract_id === first.declaration.contract_id);
        if (!listed) throw new Error("no log entry for the first snapshot");
        listed.active = true;
        const read = lookups(archive, log);
        read.set(first.declaration.contract_id, {
          status: "active",
          template_id: log.head.template_id ?? null,
          signatories: [log.publisher.party_id],
          declaration: onLedger(first, log),
        });
        const report = await run({ ledger: ledger(read, []) });
        expect(report.snapshots[0]).toMatchObject({ anchored: "not_anchored" });
        expect(findings(report, "ledger")).toContainEqual(
          expect.stringMatching(
            /^fail declaration for 2027-01-01T00:00:00Z r1 is active, but it is not the head .*; a feed has one active declaration/,
          ),
        );
      });

      it("is in the JSON form of the report", async () => {
        const { archive, log, run } = setup();
        const report = await run({ ledger: ledger(lookups(archive, log), []) });
        expect(JSON.parse(JSON.stringify(report)).snapshots[0]).toEqual({
          feed_id: "example-equity",
          as_of: "2027-01-01T00:00:00Z",
          revision: "1",
          contract_id: archive.snapshots[0]?.declaration.contract_id,
          anchored: "anchored",
          via: "log",
          detail: expect.any(String),
        });
      });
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
          "fail declaration for 2027-01-01T00:00:00Z r1 is in the head's log, but the head failed its check",
        ]),
      );
      expect(archive.snapshots).toHaveLength(2);
    });

    it("couldn't check the covered snapshots when the head lookup throws (route B)", async () => {
      const { log, run } = setup();
      const fetcher: DeclarationFetcher = {
        async fetchDeclaration() {
          throw new Error("connection reset");
        },
      };
      const report = await run({ ledger: fetcher, verbose: true });
      const ledgerFindings = findings(report, "ledger");
      expect(ledgerFindings).toContainEqual(
        "skip declaration for 2027-01-01T00:00:00Z r1 is in the head's log, but the head lookup failed",
      );
      expect(ledgerFindings.filter((f) => f.includes("the head failed its check"))).toEqual([]);
      expect(report.snapshots.map((a) => a.anchored)).toEqual(["unchecked", "unchecked"]);
      expect(report.snapshots[0]?.detail).toContain("connection reset");
      expect(report.findings.filter((f) => f.subject === log.head.contract_id)).toContainEqual(
        expect.objectContaining({
          status: "fail",
          message: "ledger lookup failed: connection reset",
        }),
      );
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
          "warn declaration for 2027-01-01T00:00:00Z r1: the log lists it as active, but the ledger reports it archived",
          "pass declaration for 2027-01-01T00:00:00Z r1 is covered by the head",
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
        "pass declaration for 2027-01-01T00:00:00Z r1 is covered by the head",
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
        "warn declaration for 2027-01-01T00:00:00Z r1: the log lists it as active, but the ledger check rejected it: CONTRACT_NOT_FOUND",
      );
    });

    it("fails an archived declaration whose entry is not in the head's log", async () => {
      const { archive, log, run } = setup();
      misplace(archive.snapshots[0] as ArchiveSnapshot);
      const report = await run({ ledger: ledger(lookups(archive, log), []) });
      expect(findings(report, "ledger")).toContainEqual(
        "fail declaration for 2027-01-01T00:00:00Z r1 is not active and its entry is not in the head's log",
      );
    });
  });
});

/**
 * Serves the first snapshot as entry 1, with the log members a later entry
 * has, so the archive is well formed but the snapshot is not in the log.
 */
function misplace(first: ArchiveSnapshot): void {
  first.declaration.log_index = "1";
  first.declaration.history = { ...first.declaration.history, previous: "00misplaced" };
  first.consistency_proof = ["0".repeat(64)];
}

describe("validateFeed and syncFeed on the same served documents", () => {
  /** The validator's and the consumer's recorded head sizes and failing item indexes. */
  async function both(fetch: FetchLike, baseline: Report) {
    const report = await validateFeed({ baseUrl: BASE, http: httpOver(fetch), since: "start" });
    const validator = {
      heads: report.heads.map((h) => h.size),
      failing: [
        ...new Set(
          newFailures(baseline, report).flatMap((f) => {
            const n = /items\/(\d+)/.exec(`${f.subject} ${f.message}`)?.[1];
            return n === undefined ? [] : [Number(n)];
          }),
        ),
      ],
      other: newFailures(baseline, report).filter(
        (f) => !/items\/\d+/.test(`${f.subject} ${f.message}`),
      ),
    };
    let consumer: { heads: string[]; failing: number[] };
    try {
      const discovery = await discover(BASE, { fetch });
      const result = await syncFeed({
        discovery,
        feed: selectFeed(discovery),
        store: new ItemStore(),
        state: null,
        fetch,
      });
      consumer = {
        heads: result.heads.map((h) => h.size),
        failing: result.items.flatMap((i, n) => (i.status === "verified" ? [] : [n])),
      };
    } catch (e) {
      // A consumer that refuses discovery records no head and checks no item.
      expect(String(e)).toMatch(/listed twice/);
      consumer = { heads: [], failing: [] };
    }
    return { validator, consumer };
  }

  async function baselineOf(fetch: FetchLike) {
    return validateFeed({ baseUrl: BASE, http: httpOver(fetch), since: "start" });
  }

  it("agree on a page entry that is not an object", async () => {
    const publisher = fakePublisher();
    const { validator, consumer } = await both(
      nullFirstOnPage(publisher.fetch),
      await baselineOf(publisher.fetch),
    );
    expect(consumer).toEqual({ heads: ["2"], failing: [0] });
    expect({ heads: validator.heads, failing: validator.failing }).toEqual(consumer);
    expect(validator.other).toEqual([]);
  });

  it("agree on a feed listed twice in discovery", async () => {
    const publisher = fakePublisher();
    const baseline = await baselineOf(publisher.fetch);
    const discovery = publisher.model.discovery as { feeds: JsonObject[] };
    discovery.feeds = [...discovery.feeds, ...discovery.feeds];
    const { validator, consumer } = await both(publisher.fetch, baseline);
    expect(consumer).toEqual({ heads: [], failing: [] });
    expect({ heads: validator.heads, failing: validator.failing }).toEqual(consumer);
  });
});
