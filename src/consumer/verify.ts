/**
 * Verifying what a feed serves (VERIFY.md "Check an item" and "Check a
 * snapshot"), with the same check functions as `cadf validate`
 * (`../validate/checks.ts`). An item is verified only when every check
 * passes: its signature under a discovery key valid at its anchor's record
 * time, its inclusion in the root its anchor names, and its methodology,
 * found by the hash it carries.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import type { ArchiveDocument, ArchiveSnapshot, CadfItem, DiscoveryFeed } from "../core/types.js";
import { errorText, itemIdOf } from "../internal/util.js";
import {
  itemDeclarationErrors,
  snapshotChainErrors,
  snapshotCorrectionErrors,
  snapshotRootErrors,
} from "../validate/checks.js";
import {
  type FeedLog,
  itemLogErrors,
  logProofErrors,
  snapshotLogErrors,
  unservedEntryErrors,
} from "../validate/log.js";
import {
  type CitedMethodology,
  findMethodology,
  type MethodologyRead,
  methodologyProblems,
  ownItemChecks,
} from "../validate/own-checks.js";
import { bundledProfiles, type ProfileDefinition, profileRef } from "../validate/profiles.js";
import { parseDocument, readDocument } from "../validate/schemas.js";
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

/** A methodology as fetched, with its hash (SPEC.md 10), or why it could not be read. */
export type MethodologyFetch = MethodologyRead;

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
  /** What `find` found, by the hash and the URL an item cites. */
  private readonly found = new Map<string, Promise<MethodologyFetch>>();

  constructor(private readonly options: MethodologyCacheOptions = {}) {}

  get(url: string): Promise<MethodologyFetch> {
    return this.hold(
      this.docs,
      url,
      () => this.load(url),
      (m) => m.ok,
    );
  }

  /**
   * The methodology an item cites (`item.evidence`): the copy beside
   * `methodologyUrl` (discovery's `methodology_url` for the feed) when it has
   * the cited hash, else the document at the cited URL, whatever its hash.
   */
  find(cited: CitedMethodology, methodologyUrl: string): Promise<MethodologyFetch> {
    return this.hold(
      this.found,
      `${cited.methodology_sha256} ${cited.methodology}`,
      () => findMethodology(cited, methodologyUrl, (url) => this.get(url)),
      (m) => m.ok && m.sha256 === cited.methodology_sha256,
    );
  }

  /** What `docs` holds under `key`, or `load`'s result, held while `keep` says so. */
  private hold(
    docs: Map<string, Promise<MethodologyFetch>>,
    key: string,
    load: () => Promise<MethodologyFetch>,
    keep: (m: MethodologyFetch) => boolean,
  ): Promise<MethodologyFetch> {
    const held = docs.get(key);
    if (held) return held;
    const doc = load().then((m) => {
      if (!keep(m) && docs.get(key) === doc) docs.delete(key);
      return m;
    });
    docs.set(key, doc);
    const max = this.options.maxEntries ?? 100;
    for (const oldest of docs.keys()) {
      if (docs.size <= max) break;
      docs.delete(oldest);
    }
    return doc;
  }

  private async load(url: string): Promise<MethodologyFetch> {
    try {
      const got = await getJson(url, this.options);
      if (!got) return { ok: false, problem: `${url} answered 304 to an unconditional request` };
      const parsed = readDocument("methodology", got.value);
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
    /** By the key's `alg`, under the discovery key named by `key_id`, valid at the anchor's record time (step 6). */
    readonly signature: Check;
    /** Leaf recomputed and folded up the RFC 6962 path to `evidence.anchor.merkle_root` (steps 3 to 5). */
    readonly inclusion: Check;
    /** The cited methodology hashes to `methodology_sha256` and lists the metric (step 7). */
    readonly methodology: Check;
    /**
     * The kind and period against the methodology entry (step 8, I1 to I3;
     * SPEC 3.3); `skipped` when the methodology was not checked.
     */
    readonly period: Check;
    /** The release block against `as_of` and the record time (SPEC 4.1). */
    readonly release: Check;
    /** The profile's vocabulary and disclosure rules (SPEC 11); `skipped` when the profile is not known. */
    readonly profile: Check;
  };
  /** Findings that do not fail the item (an unknown profile). */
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
  for (const p of archiveProblems) out.push(p.startsWith("archive: ") ? p : `archive: ${p}`);
  return out;
}

/**
 * VERIFY.md "Check an item", every step: schema, id, inclusion, signature,
 * methodology (fetched once per URL through `context.methodologies`), kind and period,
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
        period: NOT_CHECKED,
        release: NOT_CHECKED,
        profile: NOT_CHECKED,
      },
      warnings: [],
    };
  }
  const item = parsed.value;
  const own = await ownItemChecks(item, {
    feedId: context.feed.feed_id,
    keys: context.discovery.keys,
    profiles: profilesFor(context.profiles),
    methodology: (cited) => context.methodologies.find(cited, context.feed.methodology_url),
  });
  const warnings = own.profile.warnings;
  const checks = {
    schema: check([]),
    id: check([...own.id, ...(own.correction ?? [])]),
    signature: check(own.signature),
    inclusion: check(own.anchor),
    methodology: own.methodology ? check(methodologyProblems(own.methodology)) : SIGNATURE_FAILED,
    period: own.period ? check(own.period) : SKIPPED,
    release: check(own.release),
    profile: own.profile.known ? check(own.profile.errors) : SKIPPED,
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

/** One snapshot of an archive, checked. */
export interface SnapshotVerification {
  readonly revision: string;
  readonly contractId: string;
  /** The snapshot's checks passed and so did every archived item's. */
  readonly ok: boolean;
  /** Every problem: `snapshotProblems`, then each archived item's own (`<item id>: ...`). */
  readonly problems: readonly string[];
  /**
   * The snapshot's own checks (revision chain, correction, root rebuilt from
   * the items, log entry and proofs, every item of the feed) and the bindings of
   * its archived items whose own checks passed.
   */
  readonly snapshotProblems: readonly string[];
  /** Each archived item's own checks, in the archive's order. */
  readonly items: readonly ItemVerification[];
}

/** A feed item bound to the archived snapshot its anchor names. */
export interface ItemBinding {
  readonly itemId: string | null;
  readonly ok: boolean;
  readonly problems: readonly string[];
}

export interface ArchiveVerification {
  readonly url: string;
  readonly asOf: string;
  /** The archive document, when it was read and is schema-valid. */
  readonly archive: ArchiveDocument | null;
  /** True when the document, every snapshot, every archived item and every binding passed. */
  readonly ok: boolean;
  /**
   * Problems with the document itself: unreadable, schema, feed id, `as_of`, and,
   * with the checked `log`, a log entry it does not serve (VERIFY
   * "Check the log" step 3).
   */
  readonly problems: readonly string[];
  readonly snapshots: readonly SnapshotVerification[];
  /** One per item passed in `bind`, in that order (two items that share an id keep their own results). */
  readonly bindings: readonly ItemBinding[];
}

/** One archive as read, before any check that needs the log. */
export interface ArchiveRead {
  readonly url: string;
  readonly asOf: string;
  /** The schema-valid document, or null when it could not be read (`problem`). */
  readonly archive: ArchiveDocument | null;
  readonly problem: string | null;
}

/** Reads the archive of `asOf`. Never throws: an unreadable one says why. */
export async function readArchive(
  feed: DiscoveryFeed,
  asOf: string,
  options: FetchOptions,
): Promise<ArchiveRead> {
  const url = archiveUrl(feed, asOf);
  const unread = (problem: string): ArchiveRead => ({ url, asOf, archive: null, problem });
  try {
    const got = await getJson(url, options);
    if (!got) return unread(`${url} answered 304 to an unconditional request`);
    const parsed = readDocument("archive", got.value);
    return parsed.ok
      ? { url, asOf, archive: parsed.value, problem: null }
      : unread(`${url}: ${parsed.problems.map((p) => `schema: ${p}`).join("; ")}`);
  } catch (e) {
    return unread(errorText(e));
  }
}

type ArchiveContext = Pick<VerifyContext, "discovery"> &
  Partial<Pick<VerifyContext, "methodologies" | "profiles">> &
  FetchOptions & { bind?: readonly unknown[]; log?: FeedLog | null };

/**
 * VERIFY.md "Check a snapshot" for one `as_of` of `feed` (its
 * `archive_url_template` from discovery): the document's feed id and `as_of`,
 * the revision chain, each root rebuilt from its items,
 * every archived item checked in full as `verifyItem` does for `feed` and
 * bound to the snapshot that holds it, and, for every item in `bind` (items
 * from the feed's pages), that the archive holds the same item under the
 * declaration its anchor names. Each later revision must correct the latest
 * earlier one (SPEC.md 8). Each snapshot's entry,
 * history and proofs are checked against `log` (`verifyLog`; without it,
 * only that each `log_proof` folds), and each bound item's root against its
 * snapshot's `log_proof`. With `log`, every log entry of that `as_of` must be a
 * snapshot the archive serves. A problem with the document itself fails every
 * binding too. Never throws for a bad archive; an unreadable one fails.
 */
export async function verifyArchive(
  feed: DiscoveryFeed,
  asOf: string,
  context: ArchiveContext,
): Promise<ArchiveVerification> {
  return checkArchive(feed, await readArchive(feed, asOf, context), context);
}

/** The checks of `verifyArchive` on an archive already read. */
export async function checkArchive(
  feed: DiscoveryFeed,
  read: ArchiveRead,
  context: ArchiveContext,
): Promise<ArchiveVerification> {
  const { url, asOf, archive } = read;
  const bind = context.bind ?? [];
  const unbound = (problem: string): ArchiveVerification => ({
    url,
    asOf,
    archive: null,
    ok: false,
    // Every log entry of it goes unserved with it.
    problems: [
      problem,
      ...(context.log ? unservedEntryErrors(context.log, asOf, []).map((e) => `log: ${e}`) : []),
    ],
    snapshots: [],
    bindings: bind.map((raw) => ({
      itemId: itemIdOf(raw),
      ok: false,
      problems: [`archive ${url} could not be checked`],
    })),
  });
  if (!archive) return unbound(read.problem ?? `${url} could not be read`);
  const problems: string[] = [];
  if (archive.feed_id !== feed.feed_id)
    problems.push(`feed_id ${archive.feed_id} is not ${feed.feed_id}`);
  if (archive.as_of !== asOf) problems.push(`as_of ${archive.as_of} is not the requested ${asOf}`);
  // Not spread into one call: a log can have more revisions than a call takes arguments.
  if (context.log)
    for (const e of unservedEntryErrors(context.log, asOf, archive.snapshots))
      problems.push(`log: ${e}`);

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
      ...snapshotChainErrors(asOf, s, i, previous),
      ...snapshotCorrectionErrors(s, archive.snapshots.slice(0, i)),
      ...snapshotRootErrors(s),
      ...archiveLogErrors(feed, s, context.log ?? null),
    ];
    // The root commits to every item it holds: one of another feed breaks the snapshot.
    for (const item of s.items)
      if (item.feed_id !== feed.feed_id)
        errors.push(`${item.item_id} has feed_id ${item.feed_id}, not ${feed.feed_id}`);
    const checked = await Promise.all(s.items.map((item) => verifyItem(item, itemContext)));
    const itemErrors: string[] = [];
    for (const [k, v] of checked.entries()) {
      const id = s.items[k]?.item_id ?? `item ${k}`;
      for (const p of problemsOf(v)) itemErrors.push(`${id}: ${p}`);
      if (v.item && v.canonical !== null)
        for (const e of itemDeclarationErrors(v.item, v.canonical, s, asOf))
          (v.ok ? errors : itemErrors).push(`${id}: ${e}`);
    }
    snapshots.push({
      revision: s.revision,
      contractId: s.declaration.contract_id,
      ok: errors.length === 0 && itemErrors.length === 0,
      problems: [...errors, ...itemErrors],
      snapshotProblems: errors,
      items: checked,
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
          `declaration ${contractId ?? "(none)"} is not in the archive for ${asOf}`,
        ],
      };
    const verified = snapshots.find((s) => s.contractId === contractId);
    const errors = [
      ...problems.map((p) => `archive: ${p}`),
      ...itemDeclarationErrors(item, canonical, snapshot, asOf),
      ...itemLogErrors(item, snapshot, context.log ?? null).map((e) => `log: ${e}`),
    ];
    if (verified && verified.snapshotProblems.length > 0)
      errors.push(`its snapshot r${snapshot.revision} fails its checks`);
    return { itemId, ok: errors.length === 0, problems: errors };
  });

  return {
    url,
    asOf,
    archive,
    ok: problems.length === 0 && snapshots.every((s) => s.ok) && bindings.every((b) => b.ok),
    problems,
    snapshots,
    bindings,
  };
}

/** VERIFY "Check a snapshot" step 6 for one snapshot of an archive, prefixed `log: `. */
function archiveLogErrors(feed: DiscoveryFeed, s: ArchiveSnapshot, log: FeedLog | null): string[] {
  const errors = log === null ? logProofErrors(s, feed.feed_id) : snapshotLogErrors(s, log);
  return errors.map((e) => `log: ${e}`);
}
