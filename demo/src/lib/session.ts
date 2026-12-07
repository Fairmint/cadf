/**
 * What a CADF consumer does, one step at a time, with every HTTP request it
 * makes recorded against the step that made it. Each step calls the
 * `@fairmint/cadf/consumer` function a real consumer calls:
 *
 * 1. discovery: `discover(baseUrl)`
 * 2. feed and keys: `selectFeed(discovery, feedId)`; the keys come with discovery
 * 3. poll: `pollFeed(feed, state)`, from `start` the first time
 * 4. verify items: `verifyItem(raw, context)`, for the new items and, as
 *    `syncFeed` does by default, every held copy in `ItemStore.pending()`
 *    (a copy that failed only because a fetch failed passes on a later run)
 * 5. verify archive dates: `verifyArchive(feed, date, { bind, methodologies })`
 *    (every archived item checked in full, those items bound to it)
 * 6. store: `ItemStore.add` (a re-checked copy that passes is upgraded),
 *    `addSupersessions`, `effective()`, and `unconfirmedSupersessions()` for
 *    page supersessions no signed correction backs
 * 7. store the cursor: the poll's `state`
 *
 * The session keeps the cursor, the store and the methodology cache between
 * runs, as a consumer keeps them between daily polls.
 */
import {
  type AddOutcome,
  type ArchiveVerification,
  type CadfItem,
  ConsumerError,
  type Discovery,
  type DiscoveryFeed,
  discover,
  type FetchLike,
  ItemStore,
  type ItemVerification,
  type JsonObject,
  MethodologyCache,
  type MethodologyFetch,
  type PollState,
  pollFeed,
  START,
  type Supersession,
  selectFeed,
  verifyArchive,
  verifyItem,
} from "@fairmint/cadf/consumer";
import { dateOf, plural, shorten } from "./format";

export type StepId = "discovery" | "keys" | "poll" | "verify" | "archive" | "store" | "cursor";
export type StepStatus = "pending" | "running" | "ok" | "warn" | "fail" | "skipped";

export const STEP_TITLES: Readonly<Record<StepId, string>> = {
  discovery: "Read the discovery document",
  keys: "Pick the feed and load its signing keys",
  poll: "Poll the feed from the stored cursor",
  verify: "Verify every item",
  archive: "Verify each archive date",
  store: "Store items, deduplicated on item_id",
  cursor: "Store the cursor for the next poll",
};

const STEP_ORDER: readonly StepId[] = [
  "discovery",
  "keys",
  "poll",
  "verify",
  "archive",
  "store",
  "cursor",
];

export interface RequestLog {
  readonly url: string;
  /** HTTP status, or null when the request failed before an answer. */
  readonly status: number | null;
  readonly ms: number;
  /** True when the request carried `If-None-Match`. */
  readonly conditional: boolean;
  readonly error: string | null;
}

export interface Step {
  readonly id: StepId;
  readonly title: string;
  readonly status: StepStatus;
  /** One line: what happened. */
  readonly summary: string;
  readonly details: readonly string[];
  readonly requests: readonly RequestLog[];
}

/**
 * - `first`: a new consumer, from `start`.
 * - `again`: the next daily poll, from the stored cursor.
 * - `replay`: from `start` again into the same store, to show replays skipped.
 */
export type RunMode = "first" | "again" | "replay";

export interface ItemRecord {
  /** Unique per held copy: `item_id`, and `#n` for a second copy under the same id. */
  readonly key: string;
  readonly raw: JsonObject;
  readonly verification: ItemVerification;
  /** Problems binding the item to its archived snapshot; empty when it bound. */
  readonly archiveProblems: readonly string[];
  /** False when the archive of its date was not checked (the item failed its schema). */
  readonly archiveChecked: boolean;
  readonly outcome: AddOutcome;
  /** The run (1-based) that first received it. */
  readonly run: number;
}

export interface RunCounts {
  readonly received: number;
  readonly added: number;
  readonly replays: number;
  readonly conflicts: number;
  readonly invalid: number;
  /** Items whose verification or archive binding failed. */
  readonly failed: number;
  /**
   * Held copies that were unverified and were checked again this run, whether
   * re-checked from the store or received again (a replay).
   */
  readonly rechecked: number;
  /** Of those, the copies that passed and are now verified in the store. */
  readonly upgraded: number;
}

export type RunOutcome = "ok" | "warn" | "fail" | "pick-feed";

export interface RunSummary {
  readonly run: number;
  readonly mode: RunMode;
  readonly outcome: RunOutcome;
  readonly steps: readonly Step[];
  readonly counts: RunCounts;
}

const CHECK_NAMES = [
  "schema",
  "id",
  "signature",
  "inclusion",
  "methodology",
  "release",
  "profile",
] as const;
export type CheckName = (typeof CHECK_NAMES)[number];
export { CHECK_NAMES };

/** The checks that did not run (status `skipped`) on at least one item, and those that ran on every item. */
export function checkCoverage(verifications: readonly ItemVerification[]): {
  readonly notRun: readonly CheckName[];
  readonly ranOnAll: readonly CheckName[];
} {
  const notRun = CHECK_NAMES.filter((name) =>
    verifications.some((v) => v.checks[name].status === "skipped"),
  );
  return { notRun, ranOnAll: CHECK_NAMES.filter((name) => !notRun.includes(name)) };
}

/** The verify step's status and summary when no item failed a check. */
export function passSummary(verifications: readonly ItemVerification[]): {
  status: "ok" | "warn";
  summary: string;
} {
  const { notRun, ranOnAll } = checkCoverage(verifications);
  const items = plural(verifications.length, "item");
  return notRun.length > 0
    ? {
        status: "warn",
        summary: `${items} ok, but not run on every item: ${notRun.join(", ")}. Passed on all: ${ranOnAll.join(", ")}`,
      }
    : { status: "ok", summary: `All ${items} pass: ${CHECK_NAMES.join(", ")}` };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The platform `fetch`, revalidating with the server so a repeat poll really reaches it. */
export function browserFetch(): FetchLike {
  return (url, init) => globalThis.fetch(url, { ...init, cache: "no-cache" });
}

/** Where a consumer keys its stored cursor: the base URL and the feed id. */
export function cursorKey(baseUrl: string, feedId: string): string {
  return `${baseUrl} ${feedId}`;
}

export class ConsumerSession {
  discovery: Discovery | null = null;
  feed: DiscoveryFeed | null = null;
  /** The stored poll state; null before the first successful poll. */
  state: PollState | null = null;
  readonly store = new ItemStore();
  readonly records: ItemRecord[] = [];
  /** The latest archive verification of each date. */
  readonly archives = new Map<string, ArchiveVerification>();
  /** Methodologies the items cited, by URL. */
  readonly methodologyDocs = new Map<string, MethodologyFetch>();
  readonly runs: RunSummary[] = [];
  private readonly methodologies: MethodologyCache;
  private readonly fetchImpl: FetchLike;
  private requests: RequestLog[] = [];

  constructor(
    readonly baseUrl: string,
    readonly feedId: string | null,
    fetchImpl: FetchLike = browserFetch(),
  ) {
    this.fetchImpl = fetchImpl;
    this.methodologies = new MethodologyCache({ fetch: this.logged });
  }

  /** Every fetch goes through here, so each step lists the requests it made. */
  private readonly logged: FetchLike = async (url, init) => {
    const started = Date.now();
    const conditional = Object.keys(init.headers).some((h) => h.toLowerCase() === "if-none-match");
    try {
      const response = await this.fetchImpl(url, init);
      this.requests.push({
        url,
        status: response.status,
        ms: Date.now() - started,
        conditional,
        error: null,
      });
      return response;
    } catch (e) {
      this.requests.push({
        url,
        status: null,
        ms: Date.now() - started,
        conditional,
        error: errorText(e),
      });
      throw e;
    }
  };

  /** Copies of items held, by `item_id`, that `effective()` returns. */
  effectiveIds(): ReadonlySet<string> {
    return new Set(this.store.effective().map((s) => s.itemId));
  }

  /** The records of the effective items: what a consumer uses. */
  effectiveRecords(): (ItemRecord & { readonly item: CadfItem })[] {
    const ids = this.effectiveIds();
    return this.records.flatMap((r) => {
      const item = r.verification.item;
      return item && r.outcome === "added" && ids.has(item.item_id) ? [{ ...r, item }] : [];
    });
  }

  /**
   * One consumer run. `onUpdate` gets the step list after every change, so
   * a page can show it live. Never throws: a failure ends the run with a
   * failed step, and the stored cursor stays as it was.
   */
  async run(
    mode: RunMode,
    onUpdate: (steps: readonly Step[]) => void = () => {},
  ): Promise<RunSummary> {
    const runNumber = this.runs.length + 1;
    const steps = new Map<StepId, Step>(
      STEP_ORDER.map((id) => [
        id,
        { id, title: STEP_TITLES[id], status: "pending", summary: "", details: [], requests: [] },
      ]),
    );
    const list = () => STEP_ORDER.map((id) => steps.get(id) as Step);
    let counts: RunCounts = {
      received: 0,
      added: 0,
      replays: 0,
      conflicts: 0,
      invalid: 0,
      failed: 0,
      rechecked: 0,
      upgraded: 0,
    };
    const begin = (id: StepId) => {
      this.requests = [];
      steps.set(id, { ...(steps.get(id) as Step), status: "running" });
      onUpdate(list());
    };
    const end = (id: StepId, status: StepStatus, summary: string, details: string[] = []) => {
      steps.set(id, {
        ...(steps.get(id) as Step),
        status,
        summary,
        details,
        requests: this.requests,
      });
      this.requests = [];
      onUpdate(list());
    };
    const finish = (outcome: RunOutcome): RunSummary => {
      for (const id of STEP_ORDER) {
        const s = steps.get(id) as Step;
        if (s.status === "pending") steps.set(id, { ...s, status: "skipped" });
      }
      const summary: RunSummary = { run: runNumber, mode, outcome, steps: list(), counts };
      this.runs.push(summary);
      onUpdate(summary.steps);
      return summary;
    };

    // 1. Discovery: the one URL a consumer knows. Read again on every run: keys rotate.
    begin("discovery");
    try {
      this.discovery = await discover(this.baseUrl, { fetch: this.logged });
    } catch (e) {
      end("discovery", "fail", errorText(e), [
        "A consumer starts from <base URL>/.well-known/canton-asset-feed.json and takes every other URL from it.",
      ]);
      return finish("fail");
    }
    const doc = this.discovery.document;
    end(
      "discovery",
      "ok",
      `${doc.publisher.display_name} on ${doc.network}: ${plural(doc.feeds.length, "feed")}, ${plural(doc.signing_keys.length, "signing key")}, CADF ${doc.spec_version}`,
      [
        "Parsed strictly (a duplicate member or a JSON number rejects it) and checked against discovery.schema.json; feed ids and key ids are each listed once.",
        ...doc.feeds.map(
          (f) => `Feed ${f.feed_id}: ${f.title} (${f.mode} mode, ${f.profiles.join(", ")})`,
        ),
      ],
    );

    // 2. The feed and its keys.
    begin("keys");
    try {
      this.feed = selectFeed(this.discovery, this.feedId ?? undefined);
    } catch (e) {
      const several = this.feedId === null && doc.feeds.length > 1;
      end(
        "keys",
        several ? "warn" : "fail",
        several ? `This publisher lists ${doc.feeds.length} feeds: pick one.` : errorText(e),
      );
      return finish(several ? "pick-feed" : "fail");
    }
    const feed = this.feed;
    end(
      "keys",
      "ok",
      `Feed ${feed.feed_id}; ${plural(doc.signing_keys.length, "key")} (${doc.signing_keys.filter((k) => k.status === "active").length} active)`,
      [
        `feed_url ${feed.feed_url}`,
        `archive_url_template ${feed.archive_url_template}`,
        `methodology_url ${feed.methodology_url}`,
        "These URLs come from discovery, never from the consumer's own idea of the layout (SPEC 9).",
        ...doc.signing_keys.map(
          (k) =>
            `Key ${k.key_id}: ${k.alg}, ${k.status}, valid from ${k.valid_from}${k.valid_until ? ` until ${k.valid_until}` : ""}`,
        ),
      ],
    );

    // 3. Poll.
    const from: PollState | null = mode === "again" ? this.state : null;
    begin("poll");
    let poll: Awaited<ReturnType<typeof pollFeed>>;
    try {
      poll = await pollFeed(feed, from, { fetch: this.logged });
    } catch (e) {
      end("poll", "fail", errorText(e), [
        "The stored cursor is unchanged, so retrying is safe: the store skips replays.",
      ]);
      return finish("fail");
    }
    counts = { ...counts, received: poll.items.length };
    const fromCursor = from?.cursor ?? START;
    const pollDetails = [
      `since=${fromCursor === START ? START : shorten(fromCursor, 12)}${from?.etag ? " with If-None-Match" : ""}`,
      `${plural(poll.pages, "page")}, ${plural(poll.items.length, "item")}, ${plural(poll.supersessions.length, "supersession")}; followed next while has_more was true`,
      `next cursor ${shorten(poll.state.cursor, 12)}`,
    ];
    if (poll.notModified) pollDetails.push("304 Not Modified: nothing new, one request.");
    else if (poll.items.length === 0 && poll.state.etag === null)
      pollDetails.push(
        "Nothing new. No ETag was readable here: a browser sees it only when the server lists ETag in Access-Control-Expose-Headers. A server-side consumer reads it, sends If-None-Match next time, and an idle poll costs one 304.",
      );
    else if (poll.state.etag !== null)
      pollDetails.push(`ETag ${poll.state.etag} stored: the next poll sends If-None-Match.`);
    if (!poll.complete) pollDetails.push("Stopped at the page limit; the next poll continues.");
    end(
      "poll",
      poll.complete ? "ok" : "warn",
      poll.notModified
        ? "304 Not Modified: nothing new"
        : `${plural(poll.items.length, "item")} in ${plural(poll.pages, "page")}`,
      pollDetails,
    );

    // 4. Verify every new item, and check again every held copy that is not
    // verified (as `syncFeed` does by default): a copy that failed only because
    // its methodology or archive could not be fetched passes now. A held copy
    // this poll received again is checked once, as a polled item.
    begin("verify");
    const context = { discovery: this.discovery, feed, methodologies: this.methodologies };
    const polledVerifications = await Promise.all(
      poll.items.map((raw) => verifyItem(raw, context)),
    );
    const polledCanonical = new Set(polledVerifications.map((v) => v.canonical));
    const heldUnverified = this.store.pending();
    const recheck: JsonObject[] = heldUnverified
      .filter((c) => c.canonical === null || !polledCanonical.has(c.canonical))
      .map((c) => c.raw);
    // Held unverified copies this poll received again ("Read from start
    // again"): checked as polled items, and counted as re-checked too.
    const polledHeldCanonical = new Set(
      heldUnverified
        .map((c) => c.canonical)
        .filter((c): c is string => c !== null && polledCanonical.has(c)),
    );
    const polledHeld = polledHeldCanonical.size;
    const rechecked = recheck.length + polledHeld;
    const verifications = [
      ...polledVerifications,
      ...(await Promise.all(recheck.map((raw) => verifyItem(raw, context)))),
    ];
    // Every item checked this run: the polled ones first, then the re-checked copies.
    const raws: readonly JsonObject[] = [...poll.items, ...recheck];
    counts = { ...counts, rechecked };
    for (const v of verifications) {
      const url = v.item?.evidence.methodology;
      // A failed read is replaced once the methodology is read.
      if (url !== undefined && !this.methodologyDocs.get(url)?.ok)
        this.methodologyDocs.set(url, await this.methodologies.get(url));
    }
    const failedItems = verifications.filter((v) => !v.ok);
    const tally = CHECK_NAMES.map((name) => {
      const pass = verifications.filter((v) => v.checks[name].status === "pass").length;
      const fail = verifications.filter((v) => v.checks[name].status === "fail").length;
      const skipped = verifications.length - pass - fail;
      return `${name}: ${pass} pass${fail ? `, ${fail} FAIL` : ""}${skipped ? `, ${skipped} not checked` : ""}`;
    });
    const firstProblems = failedItems.slice(0, 5).map((v) => {
      const failed = CHECK_NAMES.find((n) => v.checks[n].status === "fail");
      return `${v.itemId ?? "(no item_id)"}: ${failed ? `${failed}: ${v.checks[failed].problems[0] ?? ""}` : "failed"}`;
    });
    const passed = passSummary(verifications);
    const recheckNote =
      recheck.length > 0
        ? ` (${plural(poll.items.length, "new item")}, ${plural(recheck.length, "held copy", "held copies")} re-checked)`
        : "";
    end(
      "verify",
      verifications.length === 0 ? "skipped" : failedItems.length > 0 ? "fail" : passed.status,
      verifications.length === 0
        ? "No new items to verify"
        : failedItems.length > 0
          ? `${failedItems.length} of ${plural(verifications.length, "item")} failed a check${recheckNote}`
          : `${passed.summary}${recheckNote}`,
      verifications.length === 0
        ? []
        : [
            ...tally,
            ...(recheck.length > 0
              ? [
                  `Re-checked ${plural(recheck.length, "held copy", "held copies")} that did not pass before, as syncFeed does by default (ItemStore.pending()): one that failed only because a fetch failed passes now.`,
                ]
              : []),
            "Signature: Ed25519 under the discovery key named by key_id, valid at the anchor's record time. Inclusion: the leaf folded up its RFC 6962 path to the anchor's Merkle root. Methodology: fetched once from the URL the item cites, hashed (RFC 8785), and it lists the metric.",
            ...firstProblems,
          ],
    );

    // 5. Archive dates: rebuild each snapshot root and bind each item to it.
    begin("archive");
    const byDate = new Map<string, number[]>();
    for (const [i, v] of verifications.entries()) {
      if (!v.item) continue;
      const date = dateOf(v.item.as_of);
      const list = byDate.get(date);
      if (list) list.push(i);
      else byDate.set(date, [i]);
    }
    const archiveProblems: string[][] = raws.map(() => []);
    const archiveChecked: boolean[] = raws.map(() => false);
    const dates = [...byDate.keys()].sort();
    const archiveLines: string[] = [];
    for (const date of dates) {
      const indexes = byDate.get(date) ?? [];
      const archive = await verifyArchive(feed, date, {
        discovery: this.discovery,
        // The same cache as the item checks: every archived item is checked in
        // full, methodology included, without fetching a document twice.
        methodologies: this.methodologies,
        fetch: this.logged,
        bind: indexes.map((i) => raws[i] as JsonObject),
      });
      this.archives.set(date, archive);
      for (const [k, i] of indexes.entries()) {
        archiveChecked[i] = true;
        archiveProblems[i]?.push(...(archive.bindings[k]?.problems ?? ["not bound"]));
      }
      const bound = archive.bindings.filter((b) => b.ok).length;
      archiveLines.push(
        `${date}: ${archive.ok ? "ok" : "FAIL"}, ${plural(archive.snapshots.length, "snapshot")} (roots rebuilt, revision chain checked), ${bound} of ${plural(archive.bindings.length, "item")} bound${archive.problems[0] ? `; ${archive.problems[0]}` : ""}${archive.snapshots.find((s) => !s.ok)?.problems[0] ? `; ${archive.snapshots.find((s) => !s.ok)?.problems[0]}` : ""}`,
      );
    }
    const archivesFailed = dates.filter((d) => !this.archives.get(d)?.ok).length;
    end(
      "archive",
      dates.length === 0 ? "skipped" : archivesFailed > 0 ? "fail" : "ok",
      dates.length === 0
        ? "No dates to check"
        : archivesFailed > 0
          ? `${archivesFailed} of ${plural(dates.length, "date")} failed`
          : `${plural(dates.length, "date")} checked: every snapshot root rebuilds and every item is the archive's item`,
      archiveLines,
    );

    // 6. Store, deduplicated on item_id (SPEC 3.1), corrections applied (SPEC 8).
    begin("store");
    this.store.addSupersessions(poll.supersessions);
    let added = 0;
    let replays = 0;
    let conflicts = 0;
    let invalid = 0;
    let failed = 0;
    // Held copies that pass now: re-checked copies and replays of held
    // unverified copies alike.
    let upgraded = 0;
    const conflictIds: string[] = [];
    for (const [i, raw] of poll.items.entries()) {
      const verification = verifications[i] as ItemVerification;
      const problems = archiveProblems[i] ?? [];
      const verified = verification.ok && problems.length === 0;
      if (!verified) failed++;
      const result = this.store.add(raw, {
        status: verified
          ? "verified"
          : verification.ok || verification.retryable
            ? "pending"
            : "rejected",
      });
      if (result.outcome === "replay") {
        replays++;
        if (result.upgraded) upgraded++;
        // A held unverified copy received again was checked again as a polled
        // item: its record shows that latest check, passed or not, exactly as
        // the re-check below does.
        if (
          result.upgraded ||
          (verification.canonical !== null && polledHeldCanonical.has(verification.canonical))
        )
          this.updateRecord(result.itemId, verification, problems, archiveChecked[i] ?? false);
        continue;
      }
      if (result.outcome === "invalid") {
        invalid++;
        continue;
      }
      if (result.outcome === "added") added++;
      else {
        conflicts++;
        if (result.newlyConflicted && result.itemId) conflictIds.push(result.itemId);
      }
      const id = result.itemId ?? "(no item_id)";
      const copies = this.records.filter((r) => r.raw.item_id === id).length;
      this.records.push({
        key: copies === 0 ? id : `${id}#${copies + 1}`,
        raw,
        verification,
        archiveProblems: problems,
        archiveChecked: archiveChecked[i] ?? false,
        outcome: result.outcome,
        run: runNumber,
      });
    }
    // The re-checked held copies: one that passed is upgraded in the store
    // (`ItemStore.add` with the same bytes, verified); each record shows its
    // latest check, passed or not.
    for (const [k, raw] of recheck.entries()) {
      const i = poll.items.length + k;
      const verification = verifications[i] as ItemVerification;
      const problems = archiveProblems[i] ?? [];
      const checked = archiveChecked[i] ?? false;
      if (verification.ok && problems.length === 0) {
        const result = this.store.add(raw, { status: "verified" });
        if (result.upgraded) upgraded++;
      }
      if (typeof raw.item_id === "string")
        this.updateRecord(raw.item_id, verification, problems, checked);
    }
    const stillUnverified = rechecked - upgraded;
    counts = { ...counts, added, replays, conflicts, invalid, failed, upgraded };
    const effective = this.store.effective().length;
    const storeDetails = [
      `added ${added}, replays skipped ${replays}, conflicts ${conflicts}${invalid ? `, unreadable ${invalid}` : ""}`,
      ...(rechecked > 0
        ? [
            `re-checked ${plural(rechecked, "held copy", "held copies")}, ${upgraded} now verified${stillUnverified > 0 ? `, ${stillUnverified} still unverified (checked again on the next run)` : ""}`,
          ]
        : []),
      `${plural(this.store.size, "id")} held, ${effective} effective (verified, not conflicted, not replaced by a correction)`,
      "Same item_id and same canonical JSON: a replay, skipped. Same item_id with other bytes: a conflict, kept beside the first copy and never effective (SPEC 3.1).",
    ];
    // Page supersessions are not signed: they retire nothing on their own. Only a
    // verified correction whose signed `replaces` names the item does (SPEC 8).
    const unconfirmed = this.store.unconfirmedSupersessions();
    const isUnconfirmed = (s: Supersession) =>
      unconfirmed.some((u) => u.item_id === s.item_id && u.replaced_by === s.replaced_by);
    const unconfirmedCount = poll.supersessions.filter(isUnconfirmed).length;
    if (poll.supersessions.length > 0)
      storeDetails.push(
        ...poll.supersessions.map((s) =>
          isUnconfirmed(s)
            ? `UNCONFIRMED supersession: the page says ${s.item_id} is replaced by ${s.replaced_by}, but no verified copy of ${s.replaced_by} signs replaces = ${s.item_id}; ${s.item_id} is not retired`
            : `Supersession: ${s.item_id} is replaced by ${s.replaced_by} (confirmed by the correction's signed replaces)`,
        ),
      );
    if (conflictIds.length > 0)
      storeDetails.push(...conflictIds.map((id) => `CONFLICT: ${id} was served with other bytes`));
    const warn = conflicts > 0 || failed > 0 || unconfirmedCount > 0 || stillUnverified > 0;
    end(
      "store",
      warn ? "warn" : "ok",
      `${added} added, ${replays} replays skipped, ${conflicts} conflicts${rechecked > 0 ? `; re-checked ${plural(rechecked, "held copy", "held copies")}, ${upgraded} now verified` : ""}${unconfirmedCount > 0 ? `, ${plural(unconfirmedCount, "unconfirmed supersession")}` : ""}`,
      storeDetails,
    );

    // 7. The cursor.
    begin("cursor");
    this.state = poll.state;
    end("cursor", "ok", `Stored next = ${shorten(poll.state.cursor, 12)} for ${feed.feed_id}`, [
      JSON.stringify({ [cursorKey(this.baseUrl, feed.feed_id)]: poll.state }, null, 2),
      "Keyed by base URL and feed_id. This page keeps it in memory; a consumer writes it to disk or a database after the items, and polls with it tomorrow.",
    ]);
    return finish(warn ? "warn" : "ok");
  }

  /**
   * After a held copy is checked again, the record the Run and Reports tabs
   * render shows that latest check, not the failure it replaces. Matched on
   * canonical JSON, as the store recognizes the same copy: member order does
   * not matter. Only a record that has not fully passed is replaced.
   */
  private updateRecord(
    itemId: string | null,
    verification: ItemVerification,
    archiveProblems: readonly string[],
    archiveChecked: boolean,
  ): void {
    const canonical = verification.canonical;
    if (itemId === null || canonical === null) return;
    const at = this.records.findIndex(
      (r) =>
        r.raw.item_id === itemId &&
        r.verification.canonical === canonical &&
        !(r.verification.ok && r.archiveChecked && r.archiveProblems.length === 0),
    );
    const old = this.records[at];
    if (old) this.records[at] = { ...old, verification, archiveProblems, archiveChecked };
  }
}

export { ConsumerError };
