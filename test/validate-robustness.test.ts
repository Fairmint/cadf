/**
 * `validateFeed` against a host that fails, races a publication or hides
 * items, and what its report says of what it could not or did not read.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PACKAGE_VERSION } from "../src/internal/version.js";
import { createTestFeed } from "../src/testing/index.js";
import {
  disclosureDeclarationFetcher,
  fetchHttpClient,
  formatReport,
  jsonApiDeclarationFetcher,
  type ValidateOptions,
  type ValidationReport,
  validateFeed,
} from "../src/validate/index.js";
import { type Host, hideItems, hostOf, ledgerOf } from "./helpers/host.js";

const METRIC = "example.com/issuers_count";
const START = "2027-01-01T00:00:00Z";

function validate(host: Host, options: Partial<ValidateOptions> = {}): Promise<ValidationReport> {
  return validateFeed({
    baseUrl: host.baseUrl,
    http: fetchHttpClient({ fetch: host.fetch, sleep: async () => {} }),
    ...options,
  });
}

function problems(report: ValidationReport, status = "fail"): string[] {
  return report.findings.filter((f) => f.status === status).map((f) => `${f.check}: ${f.message}`);
}

function lastLine(report: ValidationReport): string {
  return formatReport(report).split("\n").at(-1) ?? "";
}

describe("a snapshot published while the feed is validated", () => {
  it("is no failure: the log, and archives read before it, are read again", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const host = hostOf(test);
    let raced = false;
    host.answer = async (path) => {
      if (path.endsWith("/archive/2027-01-02T00:00:00Z") && !raced) {
        raced = true;
        await test.correct(START, METRIC, "99");
        await test.correct("2027-01-02T00:00:00Z", METRIC, "98");
      }
      return undefined;
    };
    const report = await validate(host, { since: "start" });
    expect(problems(report)).toEqual([]);
    expect(raced).toBe(true);
    expect(report.heads.map((h) => h.size)).toEqual(["5"]);
    expect(report.stats).toMatchObject({ archives: 3, snapshots: 5, declarations: 5 });
    expect(host.log.filter((p) => p.endsWith(`/archive/${START}`))).toHaveLength(2);
  });

  it("is no failure between a document and its conditional request, or the log and its proof", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const heads = (await validate(host)).heads;
    const raceAt = async (nth: number, matches: (path: string) => boolean, since?: string) => {
      let seen = 0;
      host.answer = async (path) => {
        if (matches(path) && ++seen === nth) await test.correct(START, METRIC, String(90 + nth));
        return undefined;
      };
      const report = await validate(host, {
        recordedHeads: heads,
        ...(since ? { since } : {}),
      });
      expect(seen).toBeGreaterThanOrEqual(nth);
      expect(problems(report)).toEqual([]);
    };
    // The second request of each is the conditional one.
    await raceAt(2, (p) => p.endsWith("/log"));
    await raceAt(2, (p) => p.endsWith("/feed.json"));
    await raceAt(1, (p) => p.includes("/log/consistency"));
    // Between the last page of a walk and the empty one that ends it.
    await raceAt(3, (p) => p.includes("/feed.json?since="), "start");
  });

  it("is no failure before the ledger check either, whose fork check it would look like", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    const host = hostOf(test);
    const ledger = ledgerOf(test);
    const lookUp = ledger.fetchDeclaration.bind(ledger);
    let raced = false;
    ledger.fetchDeclaration = async (id, context) => {
      if (!raced) {
        raced = true;
        await test.correct(START, METRIC, "99");
      }
      return lookUp(id, context);
    };
    const report = await validate(host, { since: "start", ledger });
    expect(problems(report)).toEqual([]);
    expect(report.heads.map((h) => h.size)).toEqual(["3"]);
    // The correction's items were checked too.
    expect(report.stats.items).toBe(test.items().length);
  });
});

describe("items the pages leave out", () => {
  it("fail a whole walk from start, and only that", async () => {
    const test = await createTestFeed({ snapshots: 2 });
    await test.correct(START, METRIC, "99");
    await test.publish();
    const host = hostOf(test);
    expect(problems(await validate(host, { since: "start" }))).toEqual([]);

    host.edit = hideItems((id) => id.endsWith(":r2"));
    const report = await validate(host, { since: "start" });
    expect(
      problems(report).filter((p) => p.startsWith("feed.paging: the walk from start")),
    ).toEqual([
      expect.stringMatching(
        /^feed\.paging: the walk from start leaves out \d item\(s\) of the snapshot 2027-01-01T00:00:00Z r2 \(.*:r2\), though the log lists it and the pages serve it or a newer one$/,
      ),
    ]);
    expect(report.ok).toBe(false);
    // Without a walk nothing was compared.
    expect(problems(await validate(host))).toEqual([]);
    // A walk cut short was not compared either.
    const cut = await validate(host, { since: "start", maxPages: 1 });
    expect(problems(cut).filter((p) => p.includes("leaves out"))).toEqual([]);
  });

  for (const [how, kept] of [
    ["empty", []],
    ["cut short", [START]],
  ] as [string, string[]][])
    it(`fail when the walk is ${how} and the newest page shows newer snapshots`, async () => {
      const test = await createTestFeed({ snapshots: 3 });
      const host = hostOf(test);
      const hide = hideItems((id) => !kept.some((asOf) => id.includes(asOf)));
      host.edit = (path, doc) => {
        if (!path.includes("since=start")) return;
        hide(path, doc);
        // An empty page repeats the request's cursor.
        if (kept.length === 0) doc.next = "start";
      };
      const report = await validate(host, { since: "start" });
      expect(report.ok).toBe(false);
      const missing = [START, "2027-01-02T00:00:00Z", "2027-01-03T00:00:00Z"].filter(
        (d) => !kept.includes(d),
      );
      expect(problems(report).filter((p) => p.includes("leaves out"))).toEqual(
        missing.map((d) => expect.stringContaining(`of the snapshot ${d} r1`)),
      );
    });

  it("only warn when they are the newest: the pages may be about to serve them", async () => {
    const test = await createTestFeed({ snapshots: 3 });
    const host = hostOf(test);
    host.edit = hideItems((id) => id.includes("2027-01-03T00:00:00Z"));
    const report = await validate(host, { since: "start" });
    expect(problems(report)).toEqual([]);
    expect(problems(report, "warn")).toContain(
      "feed.paging: the log lists 1 snapshot(s) newer than any the pages serve",
    );
  });
});

describe("a feed with nothing published", () => {
  it("passes with a log route that answers 404, and says it is empty", async () => {
    const host = hostOf(await createTestFeed({ snapshots: 0 }));
    const report = await validate(host, { since: "start" });
    expect(problems(report)).toEqual([]);
    expect(problems(report, "skip")).toContain("log: HTTP 404: the feed has published nothing yet");
    expect(lastLine(report)).toBe("RESULT: PASS (the feed has no items yet)");
  });

  it("passes when the first snapshot is published after its log answered 404", async () => {
    const test = await createTestFeed({ snapshots: 0 });
    const host = hostOf(test);
    host.answer = async (path) => {
      if (path.endsWith("/feed.json") && test.lastAsOf === null) await test.publish();
      return undefined;
    };
    const report = await validate(host, { since: "start" });
    expect(problems(report)).toEqual([]);
    expect(report.heads.map((h) => h.size)).toEqual(["1"]);
  });

  it("fails for a missing log once an item is served or a head was recorded", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    const heads = (await validate(host)).heads;
    expect(heads).toHaveLength(1);
    host.answer = (path) => (path.endsWith("/log") ? new Response("", { status: 404 }) : undefined);
    expect(problems(await validate(host))).toContain("log: HTTP 404, expected 200");

    const empty = hostOf(await createTestFeed({ snapshots: 0 }));
    const report = await validate(empty, { recordedHeads: heads });
    expect(problems(report)).toContain("log: HTTP 404, expected 200");
    expect(report.heads).toEqual(heads);
  });
});

describe("the report", () => {
  it("says how much of the feed it covers", async () => {
    const host = hostOf(await createTestFeed({ snapshots: 4 }));
    const newest = await validate(host);
    expect(newest.coverage).toEqual([
      {
        feed_id: "example-equity",
        snapshots_checked: 1,
        snapshots_total: 4,
        items: 6,
        walked_from: null,
      },
    ]);
    expect(lastLine(newest)).toBe(
      "RESULT: PASS (1 of 4 snapshots checked; use --since start for all)",
    );
    const all = await validate(host, { since: "start" });
    expect(lastLine(all)).toBe("RESULT: PASS (all 4 snapshot(s) checked)");
    // A report built by hand, or by an earlier version, still formats.
    const { coverage: _, reachable: __, ...old } = all;
    expect(lastLine(old)).toBe("RESULT: PASS");
  });

  it("names the versions it was made with", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(PACKAGE_VERSION).toBe(pkg.version);
    const report = await validate(hostOf(await createTestFeed({ snapshots: 0 })));
    expect(report).toMatchObject({ version: pkg.version, spec_version: "0.4" });
  });

  it("tells an outage from an invalid feed", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    expect((await validate(host)).reachable).toBe(true);
    // An answer that is wrong is an answer.
    host.answer = () => new Response("<html></html>", { status: 200 });
    const page = await validate(host);
    expect(page).toMatchObject({ ok: false, reachable: true });
    expect(problems(page)[0]).toContain("this looks like an HTML page, is the base URL right?");
    host.answer = () => new Response("", { status: 503 });
    const down = await validate(host);
    expect(down).toMatchObject({ ok: false, reachable: false });
    expect(lastLine(down)).toContain("this may be an outage");
    host.answer = () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }),
      });
    };
    const lost = await validate(host);
    expect(lost.reachable).toBe(false);
    expect(problems(lost)[0]).toBe("discovery: request failed: fetch failed (ENOTFOUND)");
  });

  it("names a URL with no scheme, and the feeds when the one asked for is not there", async () => {
    const report = await validateFeed({ baseUrl: "feed.example.com" });
    expect(problems(report)).toEqual([
      "discovery: the URL has no scheme: did you mean https://feed.example.com?",
    ]);
    const host = hostOf(await createTestFeed({ snapshots: 0 }));
    expect(problems(await validate(host, { feedId: "other" }))).toEqual([
      "discovery: no such feed in discovery, which lists example-equity",
    ]);
  });
});

describe("expect", () => {
  it("fails another publisher or network, and records none of its heads", async () => {
    const host = hostOf(await createTestFeed({ snapshots: 1 }));
    const right = { partyId: "test-publisher::1220test", network: "devnet" };
    const good = await validate(host, { expect: right });
    expect(good.ok).toBe(true);
    expect(good.heads).toHaveLength(1);
    const bad = await validate(host, {
      expect: { partyId: "someone::1220else", network: "mainnet" },
    });
    expect(problems(bad)).toEqual([
      "discovery: discovery names publisher test-publisher::1220test, expected someone::1220else",
      "discovery: discovery names network devnet, expected mainnet",
    ]);
    expect(bad.heads).toEqual([]);
  });
});

describe("recorded heads", () => {
  it("cost one consistency request however many there are, and the new head replaces them", async () => {
    const test = await createTestFeed({ snapshots: 1 });
    const host = hostOf(test);
    const heads: ValidationReport["heads"] = [];
    for (let day = 0; day < 3; day++) {
      heads.push(...(await validate(host)).heads);
      await test.publish();
    }
    expect(heads.map((h) => h.size)).toEqual(["1", "2", "3"]);
    host.log.length = 0;
    const report = await validate(host, { recordedHeads: heads });
    expect(problems(report)).toEqual([]);
    expect(host.log.filter((p) => p.includes("/consistency"))).toEqual([
      "/example-equity/log/consistency?from=3",
    ]);
    expect(report.heads.map((h) => h.size)).toEqual(["4"]);
    // An older one the log does not extend still fails, though it is not asked about.
    const forged = heads.map((h, i) => (i === 0 ? { ...h, root: "11".repeat(32) } : h));
    const caught = await validate(host, { recordedHeads: forged });
    expect(caught.ok).toBe(false);
    expect(caught.heads).toEqual(forged);
  });
});

describe("signal and fetch", () => {
  it("throws the reason when aborted, instead of returning a report", async () => {
    const host = hostOf(await createTestFeed({ snapshots: 3 }));
    const stop = new AbortController();
    host.answer = (path) => {
      if (path.includes("/archive/")) stop.abort(new Error("shutting down"));
      return undefined;
    };
    await expect(
      validateFeed({ baseUrl: host.baseUrl, fetch: host.fetch, signal: stop.signal }),
    ).rejects.toThrow("shutting down");
    expect(host.log.filter((p) => p.includes("/archive/"))).toHaveLength(1);

    // A ledger lookup cut short is no finding either.
    const later = new AbortController();
    host.answer = () => undefined;
    const ledger = {
      fetchDeclaration: async (_: string, context: { signal?: AbortSignal }) => {
        expect(context.signal).toBe(later.signal);
        later.abort(new Error("too late"));
        throw new Error("cancelled");
      },
    };
    await expect(
      validateFeed({ baseUrl: host.baseUrl, fetch: host.fetch, signal: later.signal, ledger }),
    ).rejects.toThrow("too late");
  });

  it("reaches the ledger fetchers, by their option or the lookup's context", async () => {
    const given: AbortSignal[] = [];
    const fetchImpl = (async (_: unknown, init?: RequestInit) => {
      if (init?.signal) given.push(init.signal);
      throw new Error("no ledger");
    }) as typeof fetch;
    const option = new AbortController();
    const call = new AbortController();
    const shared = { url: "https://ledger.example", fetchImpl, signal: option.signal };
    const served = { created_event_blob: "AA==", synchronizer_id: undefined } as never;
    const fetchers = [
      jsonApiDeclarationFetcher(shared),
      disclosureDeclarationFetcher({ ...shared, checker: "checker::1220" }),
    ];
    for (const fetcher of fetchers) {
      const context = { publisher_party: "p::1220", declaration: served, signal: call.signal };
      await expect(fetcher.fetchDeclaration("00ab", context)).rejects.toThrow("no ledger");
    }
    await expect(
      fetchers[0]?.listActiveDeclarations?.({
        publisher_party: "p::1220",
        feed_id: "f",
        signal: call.signal,
      }),
    ).rejects.toThrow("no ledger");
    expect(given.map((s) => s.aborted)).toEqual([false, false, false]);
    call.abort();
    expect(given.map((s) => s.aborted)).toEqual([true, true, true]);
    given.length = 0;
    option.abort();
    await expect(
      fetchers[0]?.fetchDeclaration("00ab", { publisher_party: "p::1220" }),
    ).rejects.toThrow("no ledger");
    expect(given[0]?.aborted).toBe(true);
  });

  it("retries what has no answer or says later, and nothing else", async () => {
    const seen: number[] = [];
    const statuses = [503, 429, 200, 404];
    const slept: number[] = [];
    const client = fetchHttpClient({
      fetch: async () => {
        const status = statuses.shift() ?? 500;
        seen.push(status);
        return new Response(status === 200 ? "ok" : "", {
          status,
          headers: status === 429 ? { "retry-after": "3" } : {},
        });
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect((await client.get("https://x.example/a")).body).toBe("ok");
    expect(slept).toHaveLength(2);
    expect(slept[1]).toBe(3000);
    expect((await client.get("https://x.example/b")).status).toBe(404);
    expect(seen).toEqual([503, 429, 200, 404]);
  });

  it("asks a host that is down again, whatever the size of its page", async () => {
    let requests = 0;
    const client = fetchHttpClient({
      maxBodyBytes: 5,
      fetch: async () => {
        requests++;
        return new Response("a long page of an outage", { status: 503 });
      },
      sleep: async () => {},
    });
    expect(await client.get("https://x.example/")).toMatchObject({ status: 503, body: "" });
    expect(requests).toBe(3);
  });

  it("ends at its deadline and at an abort, also when fetch or the body ignores the signal", async () => {
    const never = new Promise<never>(() => {});
    for (const fetch of [
      () => never,
      async () => ({ status: 200, headers: { get: () => null }, text: () => never }),
    ]) {
      const late = fetchHttpClient({ fetch, timeoutMs: 20, retries: 0 });
      await expect(late.get("https://x.example/")).rejects.toThrow(/timeout/i);
      const stop = new AbortController();
      const run = fetchHttpClient({ fetch }).get("https://x.example/", {}, { signal: stop.signal });
      stop.abort(new Error("stopped"));
      await expect(run).rejects.toThrow("stopped");
    }
  });

  it("bounds a body, and passes redirect and both signals on", async () => {
    const calls: { redirect: string; signal: AbortSignal }[] = [];
    const client = fetchHttpClient({
      redirect: "error",
      maxBodyBytes: 5,
      fetch: async (_, init) => {
        calls.push(init);
        return new Response("123456");
      },
      sleep: async () => {},
    });
    const stop = new AbortController();
    await expect(client.get("https://x.example/", {}, { signal: stop.signal })).rejects.toThrow(
      "larger than 5 bytes",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe("error");
    stop.abort();
    expect(calls[0]?.signal.aborted).toBe(true);
    await expect(client.get("https://x.example/", {}, { signal: stop.signal })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});
