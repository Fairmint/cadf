/**
 * The history log checks of VERIFY.md as pure functions: "Check the log"
 * (the log document rebuilt, recorded heads), "Check a snapshot" step 6 (a
 * snapshot's entry, history and proofs) and "Check an item" step 9 (an item's
 * root in the log). `cadf validate` and the browser-safe consumer run the same
 * functions. Each returns the problems it found; an empty list is a pass.
 */
import { HASH_HEX_RE } from "../core/bytes.js";
import { type LogEntry, logLeafHash, verifyConsistency, verifyLogInclusion } from "../core/log.js";
import { merkleRoot, nodeHash, splitPoint } from "../core/merkle.js";
import type {
  ArchiveSnapshot,
  CadfItem,
  DeclarationHistory,
  DiscoveryDocument,
  LogConsistencyDocument,
  LogDocument,
  LogDocumentEntry,
  LogHead,
} from "../core/types.js";
import { errorText } from "../internal/util.js";
import { parseRevision } from "./checks.js";

/**
 * A head a verifier saw: the log's size and root then. A later log must
 * extend it (SPEC.md section 6, History). Kept by `cadf validate --state`
 * and the consumer's `FollowState`.
 */
export interface RecordedHead {
  readonly feed_id: string;
  /** The log size, a decimal string. */
  readonly size: string;
  readonly root: string;
  /** The head declaration's contract id. */
  readonly contract_id: string;
  /** When it was first seen (ISO 8601). */
  readonly seen_at: string;
}

function entryCount(n: number): string {
  return n === 1 ? "entry" : `${n} entries`;
}

/** A decimal string as a safe integer, or null. */
function sizeOf(text: string): number | null {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * The newest declaration of a log entry: its last observer change, else the
 * one that anchored it (SPEC.md section 6). The head is the last entry's; a
 * declaration that follows an entry names this one as `previous`.
 */
export function newestDeclarationOf(
  entry: Pick<LogDocumentEntry, "contract_id" | "observer_changes">,
): string {
  return entry.observer_changes?.at(-1) ?? entry.contract_id;
}

/** Every declaration of a log entry: the one that anchored it, then its observer changes. */
export function declarationsOf(
  entry: Pick<LogDocumentEntry, "contract_id" | "observer_changes">,
): string[] {
  return [entry.contract_id, ...(entry.observer_changes ?? [])];
}

function entryOf(feedId: string, e: Pick<LogDocumentEntry, "as_of" | "revision" | "merkle_root">) {
  return { feedId, asOf: e.as_of, revision: e.revision, merkleRoot: e.merkle_root };
}

/**
 * A log document that rebuilt to its head's root: its entries and the root of
 * any prefix. Build one with `verifyLogDocument`.
 */
export class FeedLog {
  /** Roots of the aligned power-of-two subtrees computed so far, by `start:width`. */
  private readonly subtrees = new Map<string, string>();

  private constructor(
    readonly document: LogDocument,
    private readonly leaves: readonly string[],
  ) {}

  /** @internal Only `verifyLogDocument` builds one, once the root matched. */
  static verified(document: LogDocument, leaves: readonly string[]): FeedLog {
    return new FeedLog(document, leaves);
  }

  get feedId(): string {
    return this.document.feed_id;
  }
  get head(): LogHead {
    return this.document.head;
  }
  get entries(): readonly LogDocumentEntry[] {
    return this.document.entries;
  }
  get size(): number {
    return this.leaves.length;
  }

  /**
   * The root of the log's first `size` entries (1 <= size <= this.size).
   * Section 5.4's tree splits every prefix into aligned power-of-two
   * subtrees, which are kept, so checking every snapshot of a long log
   * hashes each node once.
   */
  rootAt(size: number): string {
    if (!Number.isSafeInteger(size) || size < 1 || size > this.size)
      throw new RangeError(`no log prefix of size ${size} in a log of ${this.size}`);
    return this.rangeRoot(0, size);
  }

  private rangeRoot(start: number, width: number): string {
    if (width === 1) return this.leaves[start] as string;
    const k = splitPoint(width);
    if (k * 2 !== width)
      return nodeHash(this.rangeRoot(start, k), this.rangeRoot(start + k, width - k));
    const key = `${start}:${width}`;
    let root = this.subtrees.get(key);
    if (root === undefined) {
      root = nodeHash(this.rangeRoot(start, k), this.rangeRoot(start + k, k));
      this.subtrees.set(key, root);
    }
    return root;
  }

  /** The head as a verifier records it. */
  recorded(seenAt: string): RecordedHead {
    return {
      feed_id: this.feedId,
      size: String(this.size),
      root: this.head.history.root,
      contract_id: this.head.contract_id,
      seen_at: seenAt,
    };
  }
}

/** The outcome of `verifyLogDocument`: the log when it rebuilt, and every problem. */
export interface LogDocumentCheck {
  readonly log: FeedLog | null;
  readonly errors: readonly string[];
}

/**
 * VERIFY "Check the log" step 2 for a schema-valid log document of
 * `feedId`: the entries are numbered 0, 1, ... and there are
 * `head.history.size` of them, no declaration is listed twice, their log
 * rebuilds to `head.history.root`, and the last entry's newest declaration
 * is the head, active, whose `previous` is the newest declaration of the
 * entry before. With `discovery`, the publisher and network are its own. The
 * log is returned only when every check passed.
 */
export function verifyLogDocument(
  doc: LogDocument,
  feedId: string,
  discovery?: Pick<DiscoveryDocument, "publisher" | "network">,
): LogDocumentCheck {
  const errors: string[] = [];
  const { head, entries } = doc;
  if (doc.feed_id !== feedId) errors.push(`feed_id ${doc.feed_id} is not ${feedId}`);
  if (discovery && doc.publisher.party_id !== discovery.publisher.party_id)
    errors.push("publisher is not the discovery document's party");
  if (discovery && doc.network !== discovery.network)
    errors.push(`network ${doc.network} is not discovery's ${discovery.network}`);
  if (head.history.size !== String(entries.length))
    errors.push(
      `head.history.size is ${head.history.size}; the log lists ${entries.length} entries`,
    );
  const seen = new Set<string>();
  for (const [i, e] of entries.entries()) {
    if (e.log_index !== String(i)) errors.push(`entry ${i} has log_index ${e.log_index}`);
    for (const id of declarationsOf(e)) {
      if (seen.has(id)) errors.push(`declaration ${id} is listed twice`);
      seen.add(id);
    }
  }
  const last = entries[entries.length - 1];
  if (
    last &&
    (newestDeclarationOf(last) !== head.contract_id || last.merkle_root !== head.merkle_root)
  )
    errors.push("the last entry is not the head");
  if (last && !last.active) errors.push("the head's entry is not marked active");
  const beforeEntry = entries[entries.length - 2];
  const before = beforeEntry ? newestDeclarationOf(beforeEntry) : null;
  if (head.history.previous !== before)
    errors.push(
      `head.history.previous is ${head.history.previous ?? "null"}; the entry before the head is ${before ?? "none"}`,
    );
  let leaves: string[];
  try {
    leaves = entries.map((e) => logLeafHash(entryOf(doc.feed_id, e)));
  } catch (e) {
    return { log: null, errors: [...errors, `an entry has no leaf: ${errorText(e)}`] };
  }
  const root = leaves.length > 0 ? merkleRoot(leaves) : null;
  if (root !== head.history.root)
    errors.push(
      `the log rebuilt from its entries has root ${root ?? "(none)"}; the head says ${head.history.root}`,
    );
  return { log: errors.length === 0 ? FeedLog.verified(doc, leaves) : null, errors };
}

/** The log pages read before giving up: 10 million entries at the specification's page size. */
export const DEFAULT_MAX_LOG_PAGES = 1000;
/** Times a log whose head moves while its pages are read is started again. */
const MAX_LOG_READS = 3;

/** Reads one page of a log document: the schema-valid page, or null when the caller reported why not. */
export type LogPageReader = (url: string) => Promise<LogDocument | null>;

function withQuery(url: string, path: string, name: string, value: string): string {
  const u = new URL(url);
  u.pathname += path;
  u.search = "";
  u.searchParams.set(name, value);
  return u.toString();
}

/** The URL of the log page that starts at entry `start`. */
export function logPageUrl(logUrl: string, start: string): string {
  return withQuery(logUrl, "", "start", start);
}

/** The URL of the consistency proof from the log of `from` entries to the head's. */
export function logConsistencyUrl(logUrl: string, from: number): string {
  return withQuery(logUrl, "/consistency", "from", String(from));
}

/**
 * VERIFY "Check the log" step 1: reads every page of the log document at
 * `url`, following `next_start`, and joins them into one document holding
 * every entry. Each page continues where the one before ended and names the
 * same head; a head that moved while the pages were read starts again, a few
 * times. A host chooses the size it claims, so `maxPages` (default 1000)
 * bounds the walk. `doc` is null when a page could not be read or a check
 * failed (`errors`).
 */
export async function readLogPages(
  url: string,
  read: LogPageReader,
  options: { readonly maxPages?: number } = {},
): Promise<{ doc: LogDocument | null; errors: string[] }> {
  for (let reads = 1; ; reads++) {
    const { moved, ...result } = await readLogOnce(
      url,
      read,
      options.maxPages ?? DEFAULT_MAX_LOG_PAGES,
    );
    if (!moved || reads >= MAX_LOG_READS) return result;
  }
}

async function readLogOnce(
  url: string,
  read: LogPageReader,
  maxPages: number,
): Promise<{ doc: LogDocument | null; errors: string[]; moved?: true }> {
  const first = await read(url);
  if (!first) return { doc: null, errors: [] };
  const fail = (error: string) => ({ doc: null, errors: [error] });
  const size = sizeOf(first.head.history.size) ?? 0;
  const entries = [...first.entries];
  let pages = 1;
  for (let next = first.next_start; next !== undefined; pages++) {
    if (pages >= maxPages)
      return fail(
        `the log has more than ${maxPages} page(s), read ${entries.length} of ${size} entries (maxLogPages)`,
      );
    if (next !== String(entries.length))
      return fail(`next_start ${next} does not follow the ${entries.length} entries read`);
    if (entries.length >= size)
      return fail(`next_start ${next} is past the head's ${size} entries`);
    const page = await read(logPageUrl(url, next));
    if (!page) return { doc: null, errors: [] };
    if (page.head.contract_id !== first.head.contract_id)
      return {
        ...fail("the head changed while the log's pages were read: read it again"),
        moved: true,
      };
    for (const e of page.entries) entries.push(e);
    next = page.next_start;
  }
  const { next_start: _last, ...whole } = first;
  return { doc: { ...whole, entries }, errors: [] };
}

/**
 * Checks a served consistency document (`logConsistencyUrl`) against a
 * recorded head of size m and root r and the current head: it is for m and
 * the head's size and root, and its proof verifies (SPEC.md 5.7). A reader
 * that recorded a head checks the feed this way without reading every entry.
 */
export function logConsistencyErrors(
  doc: LogConsistencyDocument,
  recorded: Pick<RecordedHead, "size" | "root">,
  head: { size: string; root: string },
): string[] {
  const errors: string[] = [];
  if (doc.from !== recorded.size) errors.push(`from is ${doc.from}, not ${recorded.size}`);
  if (doc.to !== head.size) errors.push(`to is ${doc.to}, not the head's size ${head.size}`);
  if (doc.head_root !== head.root) errors.push("head_root is not the head's root");
  const m = sizeOf(recorded.size);
  const n = sizeOf(head.size);
  if (
    errors.length === 0 &&
    (m === null || n === null || !verifyConsistency(m, n, recorded.root, head.root, doc.proof))
  )
    errors.push(
      `the proof does not show the log of ${recorded.size} entries (root ${recorded.root}) is a prefix of the head's`,
    );
  return errors;
}

/**
 * VERIFY "Check the log" step 4: the log extends every head recorded for its
 * feed. A recorded head of size m and root r passes when m is at most the log
 * size and the root of the log's first m entries is r; anything else means the
 * publisher rebuilt its history.
 */
export function recordedHeadErrors(log: FeedLog, recorded: readonly RecordedHead[]): string[] {
  const errors: string[] = [];
  for (const h of recorded) {
    if (h.feed_id !== log.feedId) continue;
    const named = `recorded head ${h.contract_id} (size ${h.size}, root ${h.root}, seen ${h.seen_at})`;
    const m = sizeOf(h.size);
    if (m === null || m < 1 || !HASH_HEX_RE.test(h.root)) errors.push(`${named} is malformed`);
    else if (m > log.size)
      errors.push(`the log shrank: it has ${log.size} entries, below the ${named}`);
    else if (log.rootAt(m) !== h.root)
      errors.push(
        `the publisher rebuilt its history: the root of the log's first ${entryCount(m)} is not that of the ${named}`,
      );
  }
  return errors;
}

/**
 * `heads` with the feed's head a read just verified in place of its earlier
 * ones. A log shown to extend a head extends every smaller head that one
 * extended, so the newest says all the earlier ones did. Only for a log that
 * passed `recordedHeadErrors` for every head in `heads`; the same head seen
 * again keeps its `seen_at`.
 */
export function advanceRecordedHead(
  heads: readonly RecordedHead[],
  head: RecordedHead,
): RecordedHead[] {
  const same = heads.find(
    (h) =>
      h.feed_id === head.feed_id &&
      h.size === head.size &&
      h.root === head.root &&
      h.contract_id === head.contract_id,
  );
  return [...heads.filter((h) => h.feed_id !== head.feed_id), same ?? head];
}

/** The largest recorded head of `feedId` (the last of equals), or null. */
export function largestRecordedHead(
  heads: readonly RecordedHead[],
  feedId: string,
): RecordedHead | null {
  let largest: RecordedHead | null = null;
  for (const h of heads)
    if (h.feed_id === feedId && Number(h.size) >= Number(largest?.size ?? 0)) largest = h;
  return largest;
}

/** `heads` with `head` added, unless a head of that feed, size and root is already there. */
export function withRecordedHead(
  heads: readonly RecordedHead[],
  head: RecordedHead,
): RecordedHead[] {
  const known = heads.some(
    (h) => h.feed_id === head.feed_id && h.size === head.size && h.root === head.root,
  );
  return known ? [...heads] : [...heads, head];
}

/**
 * The served `log_proof` of a snapshot folds its entry, at `log_index`, to
 * `head_root` in a log of `head_size` entries. Needs no log document.
 */
export function logProofErrors(s: ArchiveSnapshot, feedId: string): string[] {
  const index = sizeOf(s.declaration.log_index ?? "");
  if (index === null) return ["the snapshot has no log_index"];
  const proof = s.log_proof;
  if (!proof) return ["the snapshot has no log_proof, and no verified log shows its entry"];
  const headSize = sizeOf(proof.head_size);
  const ok =
    headSize !== null &&
    verifyLogInclusion({
      entry: entryOf(feedId, { ...s, merkle_root: s.declaration.merkle_root }),
      logIndex: index,
      logSize: headSize,
      path: proof.inclusion_path,
      root: proof.head_root,
    });
  return ok
    ? []
    : [
        `log_proof does not fold entry ${index} to head_root ${proof.head_root} in a log of ${proof.head_size}`,
      ];
}

/**
 * True when an archived snapshot was served with a newer head than `log`'s:
 * its proof is against a larger log, or it is an entry `log` does not have
 * yet. A snapshot was published after the log was read, so read the log again.
 */
export function servedWithNewerHead(s: ArchiveSnapshot, log: FeedLog): boolean {
  const headSize = s.log_proof ? sizeOf(s.log_proof.head_size) : null;
  const index = sizeOf(s.declaration.log_index ?? "");
  return (headSize ?? 0) > log.size || (index ?? -1) >= log.size;
}

/**
 * True when `log` gained an entry of `asOf` after its first `size` entries
 * that `snapshots` does not hold: a revision was published after
 * its archive was read, so read the archive again.
 */
export function missesNewEntry(
  log: FeedLog,
  size: number,
  asOf: string,
  snapshots: readonly Pick<ArchiveSnapshot, "declaration">[],
): boolean {
  return log.entries
    .slice(size)
    .some(
      (e) =>
        e.as_of === asOf && !snapshots.some((x) => x.declaration.contract_id === e.contract_id),
    );
}

/**
 * VERIFY "Check a snapshot" step 6, for a snapshot of `log`'s feed: the
 * log's entry at `log_index` is this snapshot's (as_of, revision, root,
 * contract id); its `history` has size `log_index + 1`, the root of that
 * prefix and the entry before as `previous`; `log_proof` folds to a head of
 * this log; and `consistency_proof` verifies from the previous log, null
 * only for the log's first entry.
 */
export function snapshotLogErrors(s: ArchiveSnapshot, log: FeedLog): string[] {
  const d = s.declaration;
  const index = sizeOf(d.log_index ?? "");
  if (index === null)
    return ["the snapshot has no log_index; every snapshot has an entry in the feed's log"];
  const entry = log.entries[index];
  if (!entry) return [`log_index ${index} is past the log's ${log.size} entries`];
  const errors: string[] = [];
  if (
    entry.contract_id !== d.contract_id ||
    entry.as_of !== s.as_of ||
    entry.revision !== s.revision ||
    entry.merkle_root !== d.merkle_root
  )
    errors.push(
      `the log's entry ${index} is not this snapshot (as_of, revision, root or contract id differ)`,
    );
  errors.push(...historyErrors(s, log, index));
  const proof = s.log_proof;
  // Optional: the log itself was just compared.
  if (proof) errors.push(...logProofErrors(s, log.feedId));
  const headSize = proof ? sizeOf(proof.head_size) : null;
  if (proof && headSize !== null) {
    if (headSize > log.size)
      errors.push(
        `log_proof names a head of size ${headSize}; the log has ${log.size}: a new head arrived, read both again`,
      );
    else if (headSize <= index)
      errors.push(`log_proof names a head of size ${headSize}, before the entry`);
    else if (log.rootAt(headSize) !== proof.head_root)
      errors.push(`log_proof.head_root is not the root of the log's first ${entryCount(headSize)}`);
  }
  return errors;
}

function historyErrors(s: ArchiveSnapshot, log: FeedLog, index: number): string[] {
  // Served documents are untrusted: a member the types require may still be missing.
  const h: DeclarationHistory | null | undefined = s.declaration.history;
  if (h === undefined || h === null)
    return ["the snapshot has no history; every declaration carries one"];
  const errors: string[] = [];
  const size = index + 1;
  if (h.size !== String(size))
    errors.push(`history.size is ${h.size}; log_index ${index} makes it ${size}`);
  else if (h.root !== log.rootAt(size))
    errors.push(`history.root is not the root of the log's first ${entryCount(size)}`);
  const entryBefore = log.entries[index - 1];
  const previous = entryBefore ? newestDeclarationOf(entryBefore) : null;
  if (h.previous !== previous)
    errors.push(
      `history.previous is ${h.previous ?? "null"}; the entry before is ${previous ?? "none"}`,
    );
  const proof: string[] | null | undefined = s.consistency_proof;
  if (proof === undefined) errors.push("the snapshot has no consistency_proof member");
  else if (proof === null) {
    if (index > 0)
      errors.push(`consistency_proof is null at log_index ${index}; only entry 0 has none`);
  } else if (index === 0) errors.push("consistency_proof is served for the log's first entry");
  else if (!verifyConsistency(index, size, log.rootAt(index), h.root, proof))
    errors.push(
      `consistency_proof does not prove the log of ${index} entries is a prefix of this one`,
    );
  return errors;
}

/**
 * VERIFY "Check an item" step 9: the entry built from the item (its feed id,
 * `as_of`, revision and anchor root) folds through its snapshot's
 * `log_proof` to `head_root`, at the snapshot's `log_index`. When the archive
 * serves no `log_proof`, it is the entry of the verified `log` there.
 */
export function itemLogErrors(
  item: CadfItem,
  s: ArchiveSnapshot,
  log: FeedLog | null = null,
): string[] {
  const anchor = item.evidence.anchor;
  const rev = parseRevision(item.item_id);
  if (!anchor || !rev) return ["the item has no anchor or no revision"];
  const index = sizeOf(s.declaration.log_index ?? "");
  const proof = s.log_proof;
  if (index === null) return ["its snapshot has no log_index"];
  if (!proof) {
    if (log === null) return ["its snapshot has no log_proof, and no verified log shows its entry"];
    const logged = log.entries[index];
    return log.feedId === item.feed_id &&
      logged?.as_of === item.as_of &&
      logged.revision === String(rev.revision) &&
      logged.merkle_root === anchor.merkle_root
      ? []
      : [`its root is not entry ${index} of the log`];
  }
  const headSize = sizeOf(proof.head_size);
  const entry: LogEntry = {
    feedId: item.feed_id,
    asOf: item.as_of,
    revision: rev.revision,
    merkleRoot: anchor.merkle_root,
  };
  const ok =
    headSize !== null &&
    verifyLogInclusion({
      entry,
      logIndex: index,
      logSize: headSize,
      path: proof.inclusion_path,
      root: proof.head_root,
    });
  return ok ? [] : [`its root is not entry ${index} of the log with head root ${proof.head_root}`];
}

/**
 * VERIFY "Check the log" step 3 for one archive: every entry of the log
 * of that `as_of` is a snapshot the archive serves, by contract
 * id. A logged snapshot the archive hides (a correction left out) is a failure.
 */
export function unservedEntryErrors(
  log: FeedLog,
  asOf: string,
  snapshots: readonly Pick<ArchiveSnapshot, "declaration">[],
): string[] {
  const served = new Set(snapshots.map((x) => x.declaration.contract_id));
  return log.entries
    .filter((e) => e.as_of === asOf && !served.has(e.contract_id))
    .map((e) => `log entry ${e.log_index} (${e.contract_id}) is not in the archive`);
}
