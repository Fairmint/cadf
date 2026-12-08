/**
 * Verifying what a feed serves (VERIFY.md "Check an item" and "Check a
 * snapshot"), with the same check functions as `cadf validate`
 * (`../validate/checks.ts`). An item is verified only when every check
 * passes: its signature under a discovery key valid at its anchor's record
 * time, its inclusion in the root its anchor names, and its methodology,
 * fetched from the URL it cites, hashing to the hash it carries.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { verifyItemAnchor } from "../core/item.js";
import type {
  ArchiveDocument,
  ArchiveSnapshot,
  CadfItem,
  DiscoveryFeed,
  LogDocumentEntry,
} from "../core/types.js";
import { errorText, itemIdOf } from "../internal/util.js";
import type { Methodology } from "../publisher/types.js";
import {
  correctionErrors,
  itemDeclarationErrors,
  itemIdErrors,
  itemSignatureErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  methodologyHashErrors,
  releaseProblems,
  snapshotChainErrors,
  snapshotCorrectionErrors,
  snapshotRootErrors,
} from "../validate/checks.js";
import {
  entryHasHistory,
  type FeedLog,
  itemLogErrors,
  logProofErrors,
  previousEntryToJudge,
  snapshotLogErrors,
  unservedEntryErrors,
} from "../validate/log.js";
import {
  bundledProfiles,
  checkItemProfile,
  type ProfileDefinition,
  profileRef,
} from "../validate/profiles.js";
import { parseDocument } from "../validate/schemas.js";
import { archiveUrl, type Discovery } from "./discovery.js";
import { type FetchOptions, getJson } from "./http.js";

/**
 * One check's outcome: `pass` with no problems, `fail` with at least one, or
 * `skipped` when the check could not run (an unknown profile) and does not
 * fail the item.
 */
export interface Check {
  readonly status: "pass" | "fail" | "skipped";
  readonly problems: readonly string[];
}

function check(problems: readonly string[]): Check {
  return { status: problems.length === 0 ? "pass" : "fail", problems };
}

/** A methodology fetched from the URL items cite, with its hash (SPEC.md 10), or why it could not be read. */
export type MethodologyFetch =
  | { readonly ok: true; readonly methodology: Methodology; readonly sha256: string }
  | { readonly ok: false; readonly problem: string };

/** Options of a `MethodologyCache`. */
export interface MethodologyCacheOptions extends FetchOptions {
  /** Documents kept; the oldest is dropped past it. Default 100. */
  maxEntries?: number;
}

/**
 * Methodology documents by URL, each fetched once. Only documents that were
 * read and are schema-valid stay cached: a failed read is tried again on
 * the next `get` (calls made while it is in flight share it). `verifyItem`
 * asks only for URLs a valid signature covers, so a feed cannot make the
 * cache fetch or keep arbitrary URLs.
 */
export class MethodologyCache {
  private readonly docs = new Map<string, Promise<MethodologyFetch>>();

  constructor(private readonly options: MethodologyCacheOptions = {}) {}

  get(url: string): Promise<MethodologyFetch> {
    const held = this.docs.get(url);
    if (held) return held;
    const doc = this.load(url).then((m) => {
      if (!m.ok && this.docs.get(url) === doc) this.docs.delete(url);
      return m;
    });
    this.docs.set(url, doc);
    const max = this.options.maxEntries ?? 100;
    for (const oldest of this.docs.keys()) {
      if (this.docs.size <= max) break;
      this.docs.delete(oldest);
    }
    return doc;
  }

  private async load(url: string): Promise<MethodologyFetch> {
    try {
      const got = await getJson(url, this.options);
      if (!got) return { ok: false, problem: `${url} answered 304 to an unconditional request` };
      const parsed = parseDocument("methodology", got.value);
      if (!parsed.ok)
        return {
          ok: false,
          problem: `${url}: ${parsed.problems.map((p) => `schema: ${p}`).join("; ")}`,
        };
      const methodology = parsed.value;
      return { ok: true, methodology, sha256: sha256Hex(utf8(canonicalize(methodology))) };
    } catch (e) {
      return { ok: false, problem: `could not read methodology ${url}: ${errorText(e)}` };
    }
  }
}

/** What `verifyItem` checks an item against. */
export interface VerifyContext {
  readonly discovery: Discovery;
  /** The feed the item was served in. */
  readonly feed: DiscoveryFeed;
  readonly methodologies: MethodologyCache;
  /** Profiles beyond the bundled ones. */
  readonly profiles?: readonly ProfileDefinition[];
}

export interface ItemVerification {
  /** `item_id`, when the item has a string one. */
  readonly itemId: string | null;
  /** The typed item, once it passed the served-item schema; null otherwise. */
  readonly item: CadfItem | null;
  /** Its canonical JSON, or null when it has none (a number, an unpaired surrogate). */
  readonly canonical: string | null;
  /** True when every check passed. */
  readonly ok: boolean;
  /**
   * True when the item failed only checks that depend on another document
   * (its methodology, or a signing key the discovery document read does not
   * list yet), so checking it again later can pass. False when it passed, or
   * when its own bytes fail a check: that never changes.
   */
  readonly retryable: boolean;
  readonly checks: {
    /** Strict JSON and `item.schema.json#/$defs/served` (VERIFY step 1). */
    readonly schema: Check;
    /** Id grammar and, for a correction, `replaces` (step 2, SPEC 8). */
    readonly id: Check;
    /** Ed25519 under the discovery key named by `key_id`, valid at the anchor's record time (step 6). */
    readonly signature: Check;
    /** Leaf recomputed and folded up the RFC 6962 path to `evidence.anchor.merkle_root` (steps 3 to 5). */
    readonly inclusion: Check;
    /** The cited methodology hashes to `methodology_sha256` and lists the metric (step 7). */
    readonly methodology: Check;
    /** The release block against the snapshot date and record time (SPEC 4.1). */
    readonly release: Check;
    /** The profile's vocabulary and disclosure rules (SPEC 11); `skipped` when the profile is not known. */
    readonly profile: Check;
  };
  /** Findings that do not fail the item (an unknown profile, an odd `next_release_not_before`). */
  readonly warnings: readonly string[];
}

let bundled: ReadonlyMap<string, ProfileDefinition> | undefined;

function profilesFor(extra: readonly ProfileDefinition[] = []): Map<string, ProfileDefinition> {
  bundled ??= bundledProfiles();
  const profiles = new Map(bundled);
  for (const p of extra) profiles.set(profileRef(p), p);
  return profiles;
}

const SKIPPED: Check = { status: "skipped", problems: [] };

const NOT_CHECKED: Check = check(["not checked: the item failed its schema"]);
const SIGNATURE_FAILED: Check = check(["not checked: the signature failed"]);

function canonicalOf(raw: unknown): string | null {
  try {
    return canonicalize(raw);
  } catch {
    return null;
  }
}

/**
 * Every problem of a verification, one string each: `<check>: <problem>` for
 * each failed check, then `archive: <problem>` for each archive problem.
 */
export function problemsOf(
  verification: ItemVerification,
  archiveProblems: readonly string[] = [],
): string[] {
  const out: string[] = [];
  for (const [name, c] of Object.entries(verification.checks))
    if (c.status === "fail") for (const p of c.problems) out.push(`${name}: ${p}`);
  for (const p of archiveProblems) out.push(`archive: ${p}`);
  return out;
}

/**
 * VERIFY.md "Check an item", every step: schema, id, inclusion, signature,
 * methodology (fetched once per URL through `context.methodologies`),
 * release block and profile. Never throws for a bad item; a methodology it
 * cannot read fails the methodology check. The methodology URL is fetched
 * only once the signature passed: the URL comes from the item, and an
 * unsigned one must not make the consumer request it.
 */
export async function verifyItem(raw: unknown, context: VerifyContext): Promise<ItemVerification> {
  const itemId = itemIdOf(raw);
  const canonical = canonicalOf(raw);
  const parsed = canonical === null ? null : parseDocument("servedItem", raw);
  if (!parsed?.ok) {
    return {
      itemId,
      item: null,
      canonical,
      ok: false,
      retryable: false,
      checks: {
        schema: check(
          parsed
            ? parsed.problems.map((p) => `schema: ${p}`)
            : ["not canonical JSON (a CADF document has no numbers and no unpaired surrogates)"],
        ),
        id: NOT_CHECKED,
        signature: NOT_CHECKED,
        inclusion: NOT_CHECKED,
        methodology: NOT_CHECKED,
        release: NOT_CHECKED,
        profile: NOT_CHECKED,
      },
      warnings: [],
    };
  }
  const item = parsed.value;
  const warnings: string[] = [];
  const anchor = verifyItemAnchor(item);
  const release = releaseProblems(item);
  warnings.push(...release.warnings);
  const profile = checkItemProfile(item, profilesFor(context.profiles));
  warnings.push(...profile.warnings);
  const signature = check(itemSignatureErrors(item, context.discovery.keys));
  const checks = {
    schema: check([]),
    id: check([...itemIdErrors(item, context.feed.feed_id), ...(correctionErrors(item) ?? [])]),
    signature,
    inclusion: check(anchor.ok ? [] : [`wrong root: ${anchor.reason}`]),
    methodology:
      signature.status === "pass"
        ? check(await methodologyProblems(item, context))
        : SIGNATURE_FAILED,
    release: check(release.errors),
    profile: profile.known ? check(profile.errors) : SKIPPED,
  };
  const ok = Object.values(checks).every((c) => c.status !== "fail");
  const keyMissing =
    item.signature !== undefined && !context.discovery.keys.has(item.signature.key_id);
  const retryable =
    !ok &&
    Object.entries(checks).every(
      ([name, c]) =>
        c.status !== "fail" || name === "methodology" || (name === "signature" && keyMissing),
    );
  return { itemId, item, canonical, ok, retryable, checks, warnings };
}

async function methodologyProblems(item: CadfItem, context: VerifyContext): Promise<string[]> {
  const m = await context.methodologies.get(item.evidence.methodology);
  if (!m.ok) return [m.problem];
  const hash = methodologyHashErrors(item, m.sha256);
  if (hash.length > 0) return hash;
  return [
    ...methodologyDocumentErrors(m.methodology, context.feed.feed_id),
    ...methodologyErrors(item, m.methodology),
  ];
}

/** One snapshot of an archive date, checked. */
export interface SnapshotVerification {
  readonly revision: string;
  readonly contractId: string;
  /** The snapshot's checks passed and so did every archived item's. */
  readonly ok: boolean;
  /** Every problem: `snapshotProblems`, then each archived item's own (`<item id>: ...`). */
  readonly problems: readonly string[];
  /**
   * The snapshot's own checks (revision chain, correction, root rebuilt from
   * the items and padding leaves, log entry and proofs) and the bindings of
   * its archived items whose own checks passed. Only these hold a feed's log
   * head back: an item failing its own checks (a bad signature) does not.
   */
  readonly snapshotProblems: readonly string[];
}

/** A feed item bound to the archived snapshot its anchor names. */
export interface ItemBinding {
  readonly itemId: string | null;
  readonly ok: boolean;
  readonly problems: readonly string[];
}

export interface ArchiveVerification {
  readonly url: string;
  readonly date: string;
  /** The archive document, when it was read and is schema-valid. */
  readonly archive: ArchiveDocument | null;
  /** True when the document, every snapshot, every archived item and every binding passed. */
  readonly ok: boolean;
  /**
   * Problems with the document itself: unreadable, schema, feed id, date, and,
   * with the checked `log`, a log entry of the date it does not serve (VERIFY
   * "Check the log" step 3).
   */
  readonly problems: readonly string[];
  readonly snapshots: readonly SnapshotVerification[];
  /** One per item passed in `bind`, in that order (two items that share an id keep their own results). */
  readonly bindings: readonly ItemBinding[];
}

/**
 * VERIFY.md "Check a snapshot" for one date of `feed` (its
 * `archive_url_template` from discovery): the document's feed id and date,
 * the revision chain, each root rebuilt from its items and padding leaves,
 * every archived item checked in full as `verifyItem` does for `feed` and
 * bound to the snapshot that holds it, and, for every item in `bind` (items
 * from the feed's pages), that the archive holds the same item under the
 * declaration its anchor names. Each later revision must correct the latest
 * earlier one (SPEC.md 8). In a feed with a log, each snapshot's entry,
 * history and proofs are checked against `log` (`verifyLog`; without it,
 * only that each `log_proof` folds), and each bound item's root against its
 * snapshot's `log_proof`. With `log`, every log entry of the date must be a
 * snapshot the archive serves. A problem with the document itself fails every
 * binding too. Never throws for a bad archive; an unreadable one fails.
 */
export async function verifyArchive(
  feed: DiscoveryFeed,
  date: string,
  context: Pick<VerifyContext, "discovery"> &
    Partial<Pick<VerifyContext, "methodologies" | "profiles">> &
    FetchOptions & { bind?: readonly unknown[]; log?: FeedLog | null },
): Promise<ArchiveVerification> {
  const url = archiveUrl(feed, date);
  const bind = context.bind ?? [];
  const unbound = (problem: string): ArchiveVerification => ({
    url,
    date,
    archive: null,
    ok: false,
    problems: [problem],
    snapshots: [],
    bindings: bind.map((raw) => ({
      itemId: itemIdOf(raw),
      ok: false,
      problems: [`archive ${url} could not be checked`],
    })),
  });
  let value: unknown;
  try {
    const got = await getJson(url, context);
    if (!got) return unbound(`${url} answered 304 to an unconditional request`);
    value = got.value;
  } catch (e) {
    return unbound(errorText(e));
  }
  const parsed = parseDocument("archive", value);
  if (!parsed.ok)
    return unbound(`${url}: ${parsed.problems.map((p) => `schema: ${p}`).join("; ")}`);
  const archive = parsed.value;
  const problems: string[] = [];
  if (archive.feed_id !== feed.feed_id)
    problems.push(`feed_id ${archive.feed_id} is not ${feed.feed_id}`);
  if (archive.date !== date) problems.push(`date ${archive.date} is not the requested ${date}`);
  if (feed.history === "log" && context.log)
    problems.push(
      ...unservedEntryErrors(context.log, date, archive.snapshots).map((e) => `log: ${e}`),
    );

  const itemContext: VerifyContext = {
    discovery: context.discovery,
    feed,
    methodologies: context.methodologies ?? new MethodologyCache(context),
    ...(context.profiles ? { profiles: context.profiles } : {}),
  };
  const snapshots: SnapshotVerification[] = [];
  for (const [i, s] of archive.snapshots.entries()) {
    const previous = i > 0 ? (archive.snapshots[i - 1] ?? null) : null;
    const errors = [
      ...snapshotChainErrors(date, s, i, previous),
      ...snapshotCorrectionErrors(s, archive.snapshots.slice(0, i)),
      ...snapshotRootErrors(s),
      ...(await archiveLogErrors(feed, s, archive.snapshots, context.log ?? null, context)),
    ];
    const checked = await Promise.all(s.items.map((item) => verifyItem(item, itemContext)));
    const itemErrors: string[] = [];
    for (const [k, v] of checked.entries()) {
      const id = s.items[k]?.item_id ?? `item ${k}`;
      for (const p of problemsOf(v)) itemErrors.push(`${id}: ${p}`);
      if (v.item && v.canonical !== null)
        for (const e of itemDeclarationErrors(v.item, v.canonical, s, date))
          (v.ok ? errors : itemErrors).push(`${id}: ${e}`);
    }
    snapshots.push({
      revision: s.revision,
      contractId: s.declaration.contract_id,
      ok: errors.length === 0 && itemErrors.length === 0,
      problems: [...errors, ...itemErrors],
      snapshotProblems: errors,
    });
  }

  const bindings = bind.map((raw): ItemBinding => {
    const itemId = itemIdOf(raw);
    const canonical = canonicalOf(raw);
    const served = canonical === null ? null : parseDocument("servedItem", raw);
    if (canonical === null || !served?.ok)
      return {
        itemId,
        ok: false,
        problems: [...problems.map((p) => `archive: ${p}`), "not a served item"],
      };
    const item = served.value;
    const contractId = item.evidence.anchor?.contract_id;
    const snapshot = archive.snapshots.find((s) => s.declaration.contract_id === contractId);
    if (!snapshot)
      return {
        itemId,
        ok: false,
        problems: [
          ...problems.map((p) => `archive: ${p}`),
          `declaration ${contractId ?? "(none)"} is not in the archive for ${date}`,
        ],
      };
    const verified = snapshots.find((s) => s.contractId === contractId);
    const errors = [
      ...problems.map((p) => `archive: ${p}`),
      ...itemDeclarationErrors(item, canonical, snapshot, date),
      ...(feed.history === "log" ? itemLogErrors(item, snapshot).map((e) => `log: ${e}`) : []),
    ];
    if (verified && verified.snapshotProblems.length > 0)
      errors.push(`its snapshot r${snapshot.revision} fails its checks`);
    return { itemId, ok: errors.length === 0, problems: errors };
  });

  return {
    url,
    date,
    archive,
    ok: problems.length === 0 && snapshots.every((s) => s.ok) && bindings.every((b) => b.ok),
    problems,
    snapshots,
    bindings,
  };
}

/**
 * VERIFY "Check a snapshot" step 6 for one snapshot of an archive date,
 * prefixed `log: `. A null `consistency_proof` is judged from the previous
 * entry's snapshot: on this date, or else from the archive of its date.
 */
async function archiveLogErrors(
  feed: DiscoveryFeed,
  s: ArchiveSnapshot,
  sameDate: readonly ArchiveSnapshot[],
  log: FeedLog | null,
  options: FetchOptions,
): Promise<string[]> {
  if (feed.history !== "log")
    return s.declaration.log_index === undefined
      ? []
      : ["log: a feed that keeps every declaration active serves no log_index"];
  if (log === null) return logProofErrors(s, feed.feed_id).map((e) => `log: ${e}`);
  const entry = previousEntryToJudge(s, log);
  let previousHasHistory: boolean | undefined;
  if (entry) {
    let known = entryHasHistory(entry, sameDate);
    const url = archiveUrl(feed, entry.as_of.slice(0, 10));
    if (known === null) known = await servedHasHistory(url, entry, options);
    if (known === null)
      return [
        `log: consistency_proof is null and the previous entry's snapshot is not served at ${url}`,
      ];
    previousHasHistory = known;
  }
  return snapshotLogErrors(s, log, previousHasHistory).map((e) => `log: ${e}`);
}

/** Whether the archive at `url` serves `entry`'s declaration with a history; null when it cannot tell. */
async function servedHasHistory(
  url: string,
  entry: Pick<LogDocumentEntry, "contract_id">,
  options: FetchOptions,
): Promise<boolean | null> {
  try {
    const got = await getJson(url, options);
    const parsed = got ? parseDocument("archive", got.value) : null;
    return parsed?.ok ? entryHasHistory(entry, parsed.value.snapshots) : null;
  } catch {
    return null;
  }
}
