/**
 * What a CADF consumer does, one step at a time, with every HTTP request it
 * makes recorded against the step that made it. The steps are the
 * `@fairmint/cadf/consumer` calls a consumer makes:
 *
 * 1. discovery: `discover(baseUrl)`
 * 2. feed and keys: `selectFeed(discovery, feedId)`; the keys come with discovery
 * 3-6. `syncFeed`: poll from the stored cursor, verify every item (and every
 *    held copy that did not pass yet), read the feed's history log, check
 *    each archive date and bind the items to it, and store them. Its `onEvent` hook reports each of those
 *    steps as it happens, so the page shows them without doing any of them.
 * 7. store the cursor: the sync's `state`
 *
 * The session keeps the cursor, the store, the methodology cache and the log
 * heads it saw between runs, as a consumer keeps them between daily polls.
 */
import {
  type AddOutcome,
  type ArchiveVerification,
  ConsumerError,
  type Discovery,
  type DiscoveryFeed,
  discover,
  type FeedPoll,
  type FetchLike,
  ItemStore,
  type ItemVerification,
  isJsonObject,
  type JsonObject,
  type LogVerification,
  MethodologyCache,
  type MethodologyFetch,
  type PollState,
  type RecordedHead,
  START_CURSOR,
  type SyncedItem,
  type SyncResult,
  selectFeed,
  syncFeed,
} from "@fairmint/cadf/consumer";
import { plural, shorten } from "./format";

export type StepId = "discovery" | "keys" | "poll" | "verify" | "archive" | "store" | "cursor";
export type StepStatus = "pending" | "running" | "ok" | "warn" | "fail" | "skipped";

export const STEP_TITLES: Readonly<Record<StepId, string>> = {
  discovery: "Read what the publisher serves (its discovery document)",
  keys: "Pick the feed and load its signing keys",
  poll: "Download the items added since the last visit",
  verify: "Verify every item",
  archive: "Check the feed's history log and each day's archive",
  store: "Store the items, each one once",
  cursor: "Remember where to go on next time (the cursor)",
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
  "period",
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

const NETWORK_NAMES: Readonly<Record<string, string>> = {
  mainnet: "MainNet",
  devnet: "DevNet",
  testnet: "TestNet",
  localnet: "LocalNet",
};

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

/** A methodology cache that also keeps each document the items cited, for display. */
class ShownMethodologies extends MethodologyCache {
  readonly shown = new Map<string, MethodologyFetch>();

  override get(url: string): Promise<MethodologyFetch> {
    const doc = super.get(url);
    void doc.then((m) => {
      // A failed read is replaced once the methodology is read.
      if (!this.shown.get(url)?.ok) this.shown.set(url, m);
    });
    return doc;
  }
}

/** The sync steps, in order; `syncFeed` reports where it is through `onEvent`. */
type SyncStep = "poll" | "verify" | "archive" | "store";
const SYNC_STEPS: readonly SyncStep[] = ["poll", "verify", "archive", "store"];

/** What one run's `syncFeed` reported, step by step. */
interface SyncLog {
  poll: FeedPoll | null;
  readonly verified: { readonly verification: ItemVerification; readonly recheck: boolean }[];
  readonly archives: ArchiveVerification[];
  /** The feed's history log, once read. */
  logCheck: LogVerification | null;
  readonly stored: { readonly item: SyncedItem; readonly recheck: boolean }[];
  /** Items taken from an archive: verified, or held until a check that can still pass does. */
  readonly recovered: SyncedItem[];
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
  readonly runs: RunSummary[] = [];
  /** Every log head seen so far: each later log must extend them, or the publisher rebuilt its history. */
  heads: readonly RecordedHead[] = [];
  /** Items the store could not take (no string item_id), by their JSON: never records, kept across polls. */
  readonly rejected = new Map<string, ItemVerification>();
  /** What the last sync held back, and why, and whether the pages lag; null before the first. */
  sync: Pick<SyncResult, "ok" | "blocked" | "pending" | "stale"> | null = null;
  /** Ids the feed's pages left out although its log lists them, kept across polls. */
  readonly unserved = new Set<string>();
  private readonly methodologies: ShownMethodologies;
  private readonly fetchImpl: FetchLike;
  private requests: RequestLog[] = [];
  /** Called before each request, so a request starts the step it belongs to. */
  private beforeRequest: () => void = () => {};

  constructor(
    readonly baseUrl: string,
    readonly feedId: string | null,
    fetchImpl: FetchLike = browserFetch(),
  ) {
    this.fetchImpl = fetchImpl;
    this.methodologies = new ShownMethodologies({ fetch: this.logged });
  }

  /** Methodologies the items cited, by URL. */
  get methodologyDocs(): ReadonlyMap<string, MethodologyFetch> {
    return this.methodologies.shown;
  }

  /** Every fetch goes through here, so each step lists the requests it made. */
  private readonly logged: FetchLike = async (url, init) => {
    this.beforeRequest();
    const started = Date.now();
    const conditional = Object.keys(init.headers).some((h) => h.toLowerCase() === "if-none-match");
    const log = (status: number | null, error: string | null) =>
      this.requests.push({ url, status, ms: Date.now() - started, conditional, error });
    try {
      const response = await this.fetchImpl(url, init);
      log(response.status, null);
      return response;
    } catch (e) {
      log(null, errorText(e));
      throw e;
    }
  };

  /** The canonical JSON of each copy `effective()` returns: what `buildSeries` charts as usable. */
  effectiveCopies(): ReadonlySet<string> {
    const out = new Set<string>();
    for (const s of this.store.effective()) if (s.canonical !== null) out.add(s.canonical);
    return out;
  }

  /** Copies of items held, by `item_id`, that `effective()` returns. */
  effectiveIds(): ReadonlySet<string> {
    return new Set(this.store.effective().map((s) => s.itemId));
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
    const begin = (id: StepId) => {
      this.requests = [];
      steps.set(id, { ...(steps.get(id) as Step), status: "running" });
      onUpdate(list());
    };
    const end = (id: StepId, done: Pick<Step, "status" | "summary" | "details">) => {
      steps.set(id, { ...(steps.get(id) as Step), ...done, requests: this.requests });
      this.requests = [];
      onUpdate(list());
    };
    const finish = (outcome: RunOutcome, counts: RunCounts = NO_COUNTS): RunSummary => {
      for (const id of STEP_ORDER) {
        const s = steps.get(id) as Step;
        if (s.status === "pending")
          steps.set(id, { ...s, status: "skipped", summary: "Not run: an earlier step stopped." });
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
      end("discovery", {
        status: "fail",
        summary: errorText(e),
        details: [
          "A consumer starts from <base URL>/.well-known/canton-asset-feed.json and takes every other URL from it.",
        ],
      });
      return finish("fail");
    }
    const discovery = this.discovery;
    end("discovery", discoveryStep(discovery));

    // 2. The feed and its keys.
    begin("keys");
    try {
      this.feed = selectFeed(discovery, this.feedId ?? undefined);
    } catch (e) {
      const several = this.feedId === null && discovery.document.feeds.length > 1;
      end("keys", {
        status: several ? "warn" : "fail",
        summary: several
          ? `This publisher lists ${discovery.document.feeds.length} feeds: pick one.`
          : errorText(e),
        details: [],
      });
      return finish(several ? "pick-feed" : "fail");
    }
    const feed = this.feed;
    end("keys", keysStep(discovery, feed));

    // 3-6. One `syncFeed` call; its events move the page from step to step.
    const from = mode === "again" ? this.state : null;
    const pendingBefore = new Set(
      this.store.pending().flatMap((c) => (c.canonical === null ? [] : [c.canonical])),
    );
    const log: SyncLog = {
      poll: null,
      verified: [],
      archives: [],
      logCheck: null,
      stored: [],
      recovered: [],
    };
    let at: SyncStep = "poll";
    const endSync = (id: SyncStep) => {
      if (id === "poll" && log.poll) end("poll", pollStep(log.poll, from));
      else if (id === "verify") end("verify", verifyStep(log));
      else if (id === "archive") end("archive", archiveStep(log));
    };
    const advance = (to: SyncStep) => {
      while (SYNC_STEPS.indexOf(at) < SYNC_STEPS.indexOf(to)) {
        endSync(at);
        at = SYNC_STEPS[SYNC_STEPS.indexOf(at) + 1] as SyncStep;
        begin(at);
      }
    };
    // Every item is checked before the first archive request.
    this.beforeRequest = () => {
      if (at === "verify" && log.verified.length > 0) advance("archive");
    };
    begin("poll");
    let result: SyncResult;
    try {
      result = await syncFeed({
        discovery,
        feed,
        store: this.store,
        state: from,
        heads: this.heads,
        methodologies: this.methodologies,
        fetch: this.logged,
        onEvent: (event) => {
          if (event.type === "polled") {
            log.poll = event.poll;
            advance("verify");
          } else if (event.type === "verified") log.verified.push(event);
          else if (event.type === "log") {
            advance("archive");
            log.logCheck = event.log;
          } else if (event.type === "archive") {
            advance("archive");
            log.archives.push(event.archive);
            this.archives.set(event.archive.date, event.archive);
          } else if (event.type === "stored") {
            // They come together at the end: the archive step reads them all, to
            // say whether the log's head was recorded.
            log.stored.push(event);
          } else if (event.type === "recovered") log.recovered.push(event.item);
        },
      });
    } catch (e) {
      end(at, {
        status: "fail",
        summary: errorText(e),
        details: ["The stored cursor is unchanged, so retrying is safe: the store skips replays."],
      });
      return finish("fail");
    } finally {
      this.beforeRequest = () => {};
    }
    advance("store");
    this.heads = result.heads;
    this.sync = result;
    for (const id of result.unserved) this.unserved.add(id);

    const counts = this.keep(log, result, pendingBefore, runNumber);
    const store = storeStep(log, result, counts, this.store);
    end("store", store);

    // 7. The cursor.
    begin("cursor");
    this.state = result.state;
    end("cursor", {
      status: "ok",
      summary: `Stored next = ${shorten(result.state.cursor, 12)} for ${feed.feed_id}`,
      details: [
        JSON.stringify({ [cursorKey(this.baseUrl, feed.feed_id)]: result.state }, null, 2),
        "Keyed by base URL and feed_id. This page keeps it in memory; a consumer writes it to disk or a database after the items, and polls with it tomorrow.",
      ],
    });
    return finish(store.status === "warn" ? "warn" : "ok", counts);
  }

  /** Records what the sync stored, for the page to render, and counts it. */
  private keep(
    log: SyncLog,
    result: SyncResult,
    pendingBefore: ReadonlySet<string>,
    run: number,
  ): RunCounts {
    let added = 0;
    let replays = 0;
    let conflicts = 0;
    let invalid = 0;
    let failed = 0;
    let rechecked = 0;
    for (const { item, recheck } of log.stored) {
      const { raw, verification, archiveProblems, archiveChecked, added: result } = item;
      const canonical = verification.canonical;
      if (recheck || (canonical !== null && pendingBefore.has(canonical))) rechecked++;
      if (recheck) {
        this.updateRecord(result.itemId, verification, archiveProblems, archiveChecked);
        continue;
      }
      if (!item.ok) failed++;
      if (result.outcome === "replay") {
        replays++;
        // A copy received again was checked again: its record shows that latest check.
        this.updateRecord(result.itemId, verification, archiveProblems, archiveChecked);
        continue;
      }
      if (result.outcome === "invalid") {
        invalid++;
        this.rejected.set(JSON.stringify(raw), verification);
        continue;
      }
      if (!this.addRecord(item, result.outcome, run)) continue;
      if (result.outcome === "added") added++;
      else conflicts++;
    }
    // Items the pages left out, taken from the archive: shown, and not counted as received.
    for (const item of log.recovered)
      if (item.added.outcome === "added" || item.added.outcome === "conflict")
        this.addRecord(item, item.added.outcome, run);
    return {
      received: log.poll?.items.length ?? 0,
      added,
      replays,
      conflicts,
      invalid,
      failed,
      rechecked,
      upgraded: result.upgraded.length,
    };
  }

  /** Adds the record the page renders for a copy the store took; false when it is no object. */
  private addRecord(item: SyncedItem, outcome: "added" | "conflict", run: number): boolean {
    const { raw, verification, archiveProblems, archiveChecked, added } = item;
    if (!isJsonObject(raw)) return false;
    const id = added.itemId ?? "(no item_id)";
    const copies = this.records.filter((r) => r.raw.item_id === id).length;
    this.records.push({
      key: copies === 0 ? id : `${id}#${copies + 1}`,
      raw,
      verification,
      archiveProblems,
      archiveChecked,
      outcome,
      run,
    });
    return true;
  }

  /**
   * After a held copy is checked again, the record the page renders shows
   * that latest check, not the failure it replaces. Matched on canonical
   * JSON, as the store recognizes the same copy: member order does not
   * matter. Only a record that has not fully passed is replaced.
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
    if (!old) return;
    // A sync that skipped the archive leaves the earlier archive result standing.
    this.records[at] = archiveChecked
      ? { ...old, verification, archiveProblems, archiveChecked }
      : { ...old, verification };
  }
}

const NO_COUNTS: RunCounts = {
  received: 0,
  added: 0,
  replays: 0,
  conflicts: 0,
  invalid: 0,
  failed: 0,
  rechecked: 0,
  upgraded: 0,
};

type StepResult = Pick<Step, "status" | "summary" | "details">;

function discoveryStep(discovery: Discovery): StepResult {
  const doc = discovery.document;
  return {
    status: "ok",
    summary: `${doc.publisher.display_name} on ${NETWORK_NAMES[doc.network] ?? doc.network}: ${plural(doc.feeds.length, "feed")}, ${plural(doc.signing_keys.length, "signing key")}, CADF ${doc.spec_version}`,
    details: [
      "Parsed strictly (a duplicate member or a JSON number rejects it) and checked against discovery.schema.json; feed ids and key ids are each listed once.",
      ...doc.feeds.map(
        (f) => `Feed ${f.feed_id}: ${f.title} (${f.mode} mode, ${f.profiles.join(", ")})`,
      ),
    ],
  };
}

function keysStep(discovery: Discovery, feed: DiscoveryFeed): StepResult {
  const keys = discovery.document.signing_keys;
  return {
    status: "ok",
    summary: `Feed ${feed.feed_id}; ${plural(keys.length, "key")} (${keys.filter((k) => k.status === "active").length} active)`,
    details: [
      `feed_url ${feed.feed_url}`,
      `archive_url_template ${feed.archive_url_template}`,
      `methodology_url ${feed.methodology_url}`,
      "These URLs come from discovery, never from the consumer's own idea of the layout (SPEC 9).",
      ...keys.map(
        (k) =>
          `Key ${k.key_id}: ${k.alg}, ${k.status}, valid from ${k.valid_from}${k.valid_until ? ` until ${k.valid_until}` : ""}`,
      ),
    ],
  };
}

function pollStep(poll: FeedPoll, from: PollState | null): StepResult {
  const fromCursor = from?.cursor ?? START_CURSOR;
  const details = [
    `since=${fromCursor === START_CURSOR ? START_CURSOR : shorten(fromCursor, 12)}${from?.etag ? " with If-None-Match" : ""}`,
    `${plural(poll.pages, "page")}, ${plural(poll.items.length, "item")}, ${plural(poll.supersessions.length, "supersession")}; followed next while has_more was true`,
    `next cursor ${shorten(poll.state.cursor, 12)}`,
  ];
  if (poll.notModified) details.push("304 Not Modified: nothing new, one request.");
  else if (poll.items.length === 0 && poll.state.etag === null)
    details.push(
      "Nothing new. No ETag was readable here: a browser sees it only when the server lists ETag in Access-Control-Expose-Headers. A server-side consumer reads it, sends If-None-Match next time, and an idle poll costs one 304.",
    );
  else if (poll.state.etag !== null)
    details.push(`ETag ${poll.state.etag} stored: the next poll sends If-None-Match.`);
  if (!poll.complete) details.push("Stopped at the page limit; the next poll continues.");
  return {
    status: poll.complete ? "ok" : "warn",
    summary: poll.notModified
      ? "304 Not Modified: nothing new"
      : `${plural(poll.items.length, "item")} in ${plural(poll.pages, "page")}`,
    details,
  };
}

function verifyStep(log: SyncLog): StepResult {
  const verifications = log.verified.map((v) => v.verification);
  if (verifications.length === 0)
    return { status: "skipped", summary: "No new items to verify", details: [] };
  const rechecked = log.verified.filter((v) => v.recheck).length;
  const failedItems = verifications.filter((v) => !v.ok);
  const tally = CHECK_NAMES.map((name) => {
    const pass = verifications.filter((v) => v.checks[name].status === "pass").length;
    const fail = verifications.filter((v) => v.checks[name].status === "fail").length;
    const skipped = verifications.length - pass - fail;
    return `${name}: ${pass} pass${fail ? `, ${fail} FAIL` : ""}${skipped ? `, ${skipped} not checked` : ""}`;
  });
  const failures = failedItems.map((v) => {
    const failed = CHECK_NAMES.find((n) => v.checks[n].status === "fail");
    return `${v.itemId ?? "(no item_id)"}: ${failed ? `${failed}: ${v.checks[failed].problems[0] ?? ""}` : "failed"}`;
  });
  const passed = passSummary(verifications);
  const recheckNote =
    rechecked > 0
      ? ` (${plural(verifications.length - rechecked, "new item")}, ${plural(rechecked, "held copy", "held copies")} re-checked)`
      : "";
  return {
    status: failedItems.length > 0 ? "fail" : passed.status,
    summary:
      failedItems.length > 0
        ? `${failedItems.length} of ${plural(verifications.length, "item")} failed a check${recheckNote}`
        : `${passed.summary}${recheckNote}`,
    details: [
      ...tally,
      ...(rechecked > 0
        ? [
            `Re-checked ${plural(rechecked, "held copy", "held copies")} that did not pass before (ItemStore.pending()): one that failed only because a fetch failed passes now.`,
          ]
        : []),
      "Signature: Ed25519 or ML-DSA-65 under the discovery key named by key_id, valid at the anchor's record time. Inclusion: the leaf folded up its RFC 6962 path to the anchor's Merkle root. Methodology: fetched once from the URL the item cites, hashed (RFC 8785), and it lists the metric.",
      ...failures,
    ],
  };
}

function archiveStep(log: SyncLog): StepResult {
  const { archives, logCheck } = log;
  if (archives.length === 0 && logCheck === null)
    return { status: "skipped", summary: "No dates to check", details: [] };
  const failed = archives.filter((a) => !a.ok).length;
  const logFailed = logCheck !== null && !logCheck.ok;
  const dates =
    failed > 0
      ? `${failed} of ${plural(archives.length, "date")} failed`
      : `${plural(archives.length, "date")} checked: every snapshot root rebuilds and every item is the archive's item`;
  const notRecorded = logCheck && !logFailed ? headNotRecorded(log) : null;
  return {
    status: failed > 0 || logFailed ? "fail" : notRecorded !== null ? "warn" : "ok",
    summary: logFailed
      ? `The history log failed; ${dates}`
      : notRecorded !== null
        ? `The log's head was not recorded; ${dates}`
        : dates,
    details: [
      ...(logCheck ? [logLine(logCheck, notRecorded)] : []),
      ...archives.map((archive) => {
        const bound = archive.bindings.filter((b) => b.ok).length;
        const snapshotProblem = archive.snapshots.find((s) => !s.ok)?.problems[0];
        return `${archive.date}: ${archive.ok ? "ok" : "FAIL"}, ${plural(archive.snapshots.length, "snapshot")} (roots rebuilt, revision chain checked), ${bound} of ${plural(archive.bindings.length, "item")} bound${archive.problems[0] ? `; ${archive.problems[0]}` : ""}${snapshotProblem ? `; ${snapshotProblem}` : ""}`;
      }),
    ],
  };
}

/**
 * The archive step's line for the log. Every snapshot is committed through
 * the log's head, the declaration that stays active on Canton; this page
 * checks the log as served, not the head on the ledger.
 */
function logLine(check: LogVerification, notRecorded: string | null): string {
  if (!check.ok || check.log === null) return `History log: FAIL; ${check.problems.join("; ")}`;
  const { head, size } = check.log;
  const rebuilt = `${plural(size, "entry", "entries")} rebuild to the root of head ${shorten(head.contract_id, 12)}, and the log extends every head this page saw before`;
  return notRecorded === null
    ? `History log: ok, ${rebuilt}`
    : `History log: head NOT recorded, so every item checked stays pending: ${notRecorded}. The ${rebuilt}`;
}

/**
 * Why the sync did not record the log's head (VERIFY "Check the log" step
 * 4), or null when it did: the stored items' `log: head not recorded`
 * problem. A head is withheld only for an archive read this sync, so for an
 * item stored with that problem.
 */
function headNotRecorded(log: SyncLog): string | null {
  const prefix = "log: head not recorded: ";
  const problem = log.stored
    .flatMap((s) => s.item.archiveProblems)
    .find((p) => p.startsWith(prefix));
  return problem === undefined ? null : problem.slice(prefix.length);
}

function storeStep(
  log: SyncLog,
  result: SyncResult,
  counts: RunCounts,
  store: ItemStore,
): StepResult {
  const { added, replays, conflicts, invalid, failed, rechecked, upgraded } = counts;
  const stillUnverified = rechecked - upgraded;
  const supersessions = log.poll?.supersessions ?? [];
  const isUnconfirmed = (s: { item_id: string; replaced_by: string }) =>
    result.unconfirmedSupersessions.some(
      (u) => u.item_id === s.item_id && u.replaced_by === s.replaced_by,
    );
  const unconfirmed = result.unconfirmedSupersessions.length;
  const details = [
    `added ${added}, replays skipped ${replays}, conflicts ${conflicts}${invalid ? `, unreadable ${invalid}` : ""}`,
    ...(rechecked > 0
      ? [
          `re-checked ${plural(rechecked, "held copy", "held copies")}, ${upgraded} now verified${stillUnverified > 0 ? `, ${stillUnverified} still unverified (checked again on the next run)` : ""}`,
        ]
      : []),
    ...(result.recovered.length > 0
      ? [
          `${plural(result.recovered.length, "item")} the feed's pages did not serve, taken from the archive (verified)`,
        ]
      : []),
    ...result.unserved.map((id) => `LEFT OUT: the feed's pages should have served ${id}`),
    ...result.blocked.map((reason) => `Held back: ${reason}`),
    `${plural(store.size, "id")} held, ${store.effective().length} effective (verified, not conflicted, not replaced by a correction)`,
    "Same item_id and same canonical JSON: a replay, skipped. Same item_id with other bytes: a conflict, kept beside the first copy and never effective (SPEC 3.1).",
    // Page supersessions are not signed: they retire nothing on their own. Only a
    // verified correction whose signed `replaces` names the item does (SPEC 8).
    ...supersessions.map((s) =>
      isUnconfirmed(s)
        ? `UNCONFIRMED supersession: the page says ${s.item_id} is replaced by ${s.replaced_by}, but no verified copy of ${s.replaced_by} signs replaces = ${s.item_id}; ${s.item_id} is not retired`
        : `Supersession: ${s.item_id} is replaced by ${s.replaced_by} (confirmed by the correction's signed replaces)`,
    ),
    ...result.newlyConflicted.map((id) => `CONFLICT: ${id} was served with other bytes`),
  ];
  const warn =
    conflicts > 0 ||
    failed > 0 ||
    unconfirmed > 0 ||
    stillUnverified > 0 ||
    result.unserved.length > 0 ||
    !result.ok;
  return {
    status: warn ? "warn" : "ok",
    summary: `${added} added, ${replays} replays skipped, ${conflicts} conflicts${rechecked > 0 ? `; re-checked ${plural(rechecked, "held copy", "held copies")}, ${upgraded} now verified` : ""}${unconfirmed > 0 ? `, ${plural(unconfirmed, "unconfirmed supersession")}` : ""}`,
    details,
  };
}

export { ConsumerError };
