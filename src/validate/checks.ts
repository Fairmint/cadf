/**
 * The per-item and per-snapshot checks of VERIFY.md as pure functions: no
 * HTTP, no report, no Node.js built-in. `validateFeed` reports them, and the
 * browser-safe consumer (`@fairmint/cadf/consumer`) runs the same functions,
 * so both read a feed the same way. Each returns the problems it found, as
 * messages; an empty list is a pass.
 */

import { ALGORITHM_SIZES, isSignatureAlgorithm } from "../core/algorithms.js";
import { fromBase64 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { compareItemIds, itemLeafHash, makeItemId, verifyItemSignature } from "../core/item.js";
import { merkleRoot } from "../core/merkle.js";
import {
  type ArchiveSnapshot,
  type CadfItem,
  isExtensionKey,
  type SigningKey,
} from "../core/types.js";
import { compareInstants, compareUtcTimestamps, isUtcTimestamp } from "../internal/time.js";
import { errorText } from "../internal/util.js";
import type { Methodology, MethodologyMetric } from "../publisher/types.js";
import { seriesKey, seriesKeyOf } from "../rules/engine.js";
import { isInstant } from "../rules/schedule.js";
import { bundledProfiles, type ProfileDefinition } from "./profiles.js";
import { unknownValues } from "./schemas.js";

/** Parses `<base>[:rN]` item ids, where `<base>` ends in the snapshot's `as_of`. */
export function parseRevision(
  itemId: string,
): { base: string; revision: number; suffix: string | null } | null {
  const m = /^(.+:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z)(?::r([0-9]+))?$/.exec(
    itemId,
  );
  if (!m?.[1]) return null;
  return { base: m[1], revision: m[2] ? Number(m[2]) : 1, suffix: m[2] ?? null };
}

/** VERIFY "Check an item" step 2: the id follows SPEC 3.6 for the item's members, in `feedId`. */
export function itemIdErrors(item: CadfItem, feedId: string): string[] {
  const errors: string[] = [];
  const rev = parseRevision(item.item_id);
  if (item.feed_id !== feedId) errors.push(`feed_id ${item.feed_id} is not ${feedId}`);
  if (!rev) {
    errors.push("item_id does not end in an as_of");
    return errors;
  }
  if (rev.suffix !== null && rev.revision < 2)
    errors.push(`:r${rev.suffix} is invalid; only revisions 2 and up carry a suffix`);
  try {
    const expected = makeItemId({
      feedId: item.feed_id,
      metric: item.metric,
      asset: item.asset,
      dimensions: item.dimensions,
      asOf: item.as_of,
      revision: Math.max(1, rev.revision),
    });
    if (expected !== item.item_id) errors.push(`item_id should be ${expected}`);
  } catch (e) {
    errors.push(errorText(e));
  }
  return errors;
}

/**
 * SPEC 8: an item that replaces another names an earlier revision of the same
 * series and `as_of`, and a revision 1 item replaces nothing. A later revision
 * that replaces nothing adds what the earlier ones left out: whether they did
 * takes the archive (`snapshotCorrectionErrors`). Null when the item is neither
 * a correction nor claims to replace anything (nothing to check).
 */
export function correctionErrors(item: CadfItem): string[] | null {
  const rev = parseRevision(item.item_id);
  if (!rev || (item.replaces === undefined && rev.revision < 2)) return null;
  const errors: string[] = [];
  if (rev.revision === 1 && item.replaces !== undefined)
    errors.push("a revision 1 item replaces nothing");
  if (item.replaces !== undefined) {
    const r = parseRevision(item.replaces);
    // `:r1` and `:r02` are no item's id, so they name none.
    const written = r && (r.revision < 2 ? null : String(r.revision)) === r.suffix;
    if (!written || r.base !== rev.base || r.revision >= rev.revision) {
      errors.push(
        `replaces ${item.replaces}, which is not an earlier revision of the same series and as_of`,
      );
    }
  }
  return errors;
}

/** The raw public key of a published signing key, or null when it is unusable for its `alg`. */
export function signingKeyBytes(key: SigningKey): Uint8Array | null {
  if (!isSignatureAlgorithm(key.alg)) return null;
  try {
    const raw = fromBase64(key.public_key);
    return raw.length === ALGORITHM_SIZES[key.alg].publicKey ? raw : null;
  } catch {
    return null;
  }
}

/**
 * VERIFY "Check an item" step 6: the signature verifies under the published
 * key named by `signature.key_id`, whose validity covers the anchor's
 * `record_time`.
 */
export function itemSignatureErrors(
  item: CadfItem,
  keys: ReadonlyMap<string, SigningKey>,
): string[] {
  const signature = item.signature;
  const anchor = item.evidence.anchor;
  if (!signature) return ["item has no signature"];
  if (!anchor) return ["item has no anchor"];
  const keyId = signature.key_id;
  const key = keys.get(keyId);
  if (!key) return [`signing key ${keyId} is not published in discovery (missing key)`];
  if (signature.alg !== key.alg)
    return [`signature alg ${signature.alg} is not key ${keyId}'s alg ${key.alg}`];
  const unknown = unknownValues("signingKey", key);
  if (unknown.length > 0)
    return [`this version cannot read signing key ${keyId}: ${unknown.join("; ")}`];
  const raw = signingKeyBytes(key);
  if (!raw) return [`signing key ${keyId} has an unusable public key`];
  if (!verifyItemSignature(item, raw)) return [`bad signature: does not verify under key ${keyId}`];
  const t = anchor.record_time;
  const until = key.valid_until;
  if (![t, key.valid_from, ...(until === null ? [] : [until])].every(isUtcTimestamp))
    return [`record_time or key ${keyId}'s validity is not an RFC 3339 UTC timestamp`];
  if (
    compareUtcTimestamps(t, key.valid_from) < 0 ||
    (until !== null && compareUtcTimestamps(t, until) > 0)
  ) {
    return [
      `signed for a declaration recorded at ${anchor.record_time}, outside key ${keyId}'s validity`,
    ];
  }
  return [];
}

/**
 * VERIFY "Check an item" step 10 (SPEC 3.1 and 4.1): the item's times are real
 * and in order: `value_as_of` at or before `as_of`, and `as_of` and
 * `released_at` at or before the declaration's record time.
 */
export function releaseErrors(item: CadfItem): string[] {
  const { value_as_of, released_at, next_release_not_before: next } = item.release;
  const recordTime = item.evidence.anchor?.record_time;
  const errors: string[] = [];
  // The schema's pattern admits impossible instants (February 30), which no comparison can order.
  for (const [name, t] of Object.entries({
    as_of: item.as_of,
    value_as_of,
    ...(next === undefined ? {} : { next_release_not_before: next }),
  }))
    if (!isInstant(t)) errors.push(`${name} ${t} is not a UTC instant in whole seconds`);
  for (const [name, t] of Object.entries({ released_at, record_time: recordTime }))
    if (t !== undefined && !isUtcTimestamp(t))
      errors.push(`${name} ${t} is not an RFC 3339 UTC timestamp`);
  if (errors.length > 0) return errors;
  if (value_as_of > item.as_of)
    errors.push(`value_as_of ${value_as_of} is after the snapshot's as_of ${item.as_of}`);
  if (recordTime === undefined) return errors;
  for (const [name, t] of Object.entries({ as_of: item.as_of, released_at }))
    if (compareUtcTimestamps(t, recordTime) > 0)
      errors.push(`${name} ${t} is after the declaration's record_time ${recordTime}`);
  return errors;
}

/** What `methodologyDocumentErrors` checks a methodology against. */
export interface MethodologyDocumentOptions {
  /** The feed whose items cite it; its `feed_id` must be this. Unchecked when absent. */
  readonly feedId?: string;
  /** Profiles by `<profile>/<version>` for M1. Default: the bundled profiles. */
  readonly profiles?: ReadonlyMap<string, ProfileDefinition>;
}

/**
 * A methodology document names the feed (when `options.feedId` is given),
 * lists each series, a metric key with its asset and dimensions, once (an item could
 * not say which entry it follows otherwise), and its entries pass VERIFY
 * "Check an item" step 7's checks M1 to M3 (`methodologyRuleErrors`). An entry
 * with a value this version does not know is left to the items that follow it
 * (`methodologyErrors`).
 */
export function methodologyDocumentErrors(
  m: Methodology,
  options: MethodologyDocumentOptions = {},
): string[] {
  const errors: string[] = [];
  if (options.feedId !== undefined && m.feed_id !== options.feedId)
    errors.push(`methodology feed_id ${m.feed_id} is not ${options.feedId}`);
  const series = new Set<string>();
  for (const metric of m.metrics) {
    const key = seriesKey(metric);
    if (series.has(key)) errors.push(`series ${key} is listed twice`);
    series.add(key);
  }
  const known = (entry: unknown) => unknownValues("methodologyMetric", entry).length === 0;
  return [...errors, ...methodologyRuleErrors(m, options.profiles, known)];
}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * VERIFY "Check an item" step 7, M1 to M3, on each methodology entry:
 *
 * - M1: `kind` is `point` or `flow`; for a profile key, `kind` and `unit`
 *   equal the profile's (a profile `profiles` does not hold is not checked).
 * - M2: a flow has none of the rule parts for levels (`round_down`,
 *   `never_decrease`, `large_change_holdout`, `max_share`).
 * - M3: a holdout's `threshold_by`, when set, names a point of the same
 *   methodology.
 *
 * It reads the document defensively, so a publisher can name these rules in
 * words for a document that also fails its schema.
 */
export function methodologyRuleErrors(
  value: unknown,
  profiles: ReadonlyMap<string, ProfileDefinition> = bundledProfiles(),
  /** The entries to check: every one by default. */
  checked: (entry: unknown) => boolean = () => true,
): string[] {
  const metrics = isRecord(value) && Array.isArray(value.metrics) ? value.metrics : [];
  const entries = metrics.filter(isRecord);
  const errors: string[] = [];
  for (const metric of entries.filter(checked)) {
    const key = String(metric.key);
    const kind = metric.kind;
    if (kind !== "point" && kind !== "flow") {
      errors.push(`${key}: kind must be point or flow`);
    } else if (typeof metric.key === "string" && !isExtensionKey(metric.key)) {
      const profile = typeof metric.profile === "string" ? profiles.get(metric.profile) : undefined;
      const declared = profile?.metrics.find((x) => x.key === metric.key);
      if (declared && declared.kind !== kind)
        errors.push(
          `${key}: kind ${kind} is not the profile's ${declared.kind} (${String(metric.profile)})`,
        );
      if (declared && declared.unit !== metric.unit)
        errors.push(
          `${key}: unit ${String(metric.unit)} is not the profile's ${declared.unit} (${String(metric.profile)})`,
        );
    }
    const rule = isRecord(metric.rule) ? metric.rule : {};
    if (kind === "flow") {
      for (const part of ["round_down", "never_decrease", "large_change_holdout", "max_share"])
        if (rule[part] !== undefined && rule[part] !== false)
          errors.push(`${key}: ${part} is for points and must be left out on a flow`);
    }
    const holdout = rule.large_change_holdout;
    const by = isRecord(holdout) ? holdout.threshold_by : null;
    if (typeof by === "string") {
      const named = entries.filter((x) => x.key === by);
      if (named.length === 0) errors.push(`${key}: threshold_by names unknown metric ${by}`);
      else if (named.some((x) => x.kind !== "point" && checked(x)))
        errors.push(`${key}: threshold_by names the flow ${by}`);
    }
  }
  return errors;
}

/**
 * VERIFY "Check an item" step 7, first half: the methodology the item cites
 * hashes (`sha256`, of its canonical JSON) to the item's `methodology_sha256`.
 */
export function methodologyHashErrors(item: CadfItem, sha256: string): string[] {
  return sha256 === item.evidence.methodology_sha256
    ? []
    : [
        `methodology hash does not resolve: ${item.evidence.methodology} hashes to ${sha256}, the item says ${item.evidence.methodology_sha256}`,
      ];
}

const ASSET_MEMBERS = ["id_scheme", "id", "admin", "asset_class", "name", "symbol"] as const;
const SOURCE_MEMBERS = ["provider", "license"] as const;

/**
 * VERIFY "Check an item" step 7, second half: the methodology (already
 * checked against the item's hash) lists the item's series with its
 * unit, profile, aggregation, asset and source.
 */
export function methodologyErrors(item: CadfItem, m: Methodology): string[] {
  const metric = methodologyEntry(item, m);
  if (!metric) return [`${seriesKeyOf(item)} is not a series of methodology ${m.name}`];
  const unknown = unknownValues("methodologyMetric", metric);
  if (unknown.length > 0)
    return [`this version cannot read the entry of methodology ${m.name}: ${unknown.join("; ")}`];
  const errors: string[] = [];
  for (const [name, stated, expected] of [
    ["unit", item.unit, metric.unit],
    ["profile", item.profile, metric.profile],
    ["aggregation", item.privacy?.aggregation, metric.aggregation],
  ])
    if (stated !== expected)
      errors.push(`${name} ${stated ?? "(none)"} is not the methodology's ${expected ?? "(none)"}`);
  // The members this version has: one that a later version adds is ignored (SPEC.md 13).
  if (ASSET_MEMBERS.some((k) => metric.asset[k] !== item.asset[k]))
    errors.push("asset differs from the methodology's");
  if (SOURCE_MEMBERS.some((k) => metric.source?.[k] !== item.source?.[k]))
    errors.push("source differs from the methodology's");
  return errors;
}

/** The methodology entry an item follows: the one of its series. */
export function methodologyEntry(
  item: Pick<CadfItem, "metric" | "asset" | "dimensions">,
  m: Methodology,
): MethodologyMetric | undefined {
  const series = seriesKeyOf(item);
  return m.metrics.find((x) => x.key === item.metric && seriesKey(x) === series);
}

/**
 * VERIFY "Check an item" step 8 (SPEC 3.3): the item's period against the
 * entry of `m` (already checked against the item's hash) for its metric and
 * dimensions. Empty when `m` has no such entry or the entry's kind is neither
 * point nor flow: `methodologyErrors` and M1 report those.
 *
 * - I1: a period (`period_start` and `period_end`) exactly when the kind is flow;
 * - I2: both are real instants, the start before the end;
 * - I3: `release.value_as_of` is `period_end`.
 *
 * I4, a correction keeps what it corrects, needs the replaced item:
 * `correctionKeepErrors`.
 */
export function itemPeriodErrors(
  item: Pick<
    CadfItem,
    "metric" | "asset" | "dimensions" | "period_start" | "period_end" | "release"
  >,
  m: Methodology,
): string[] {
  const metric = methodologyEntry(item, m);
  if (!metric || (metric.kind !== "point" && metric.kind !== "flow")) return [];
  const start = item.period_start;
  const end = item.period_end;
  if (metric.kind === "point")
    return start === undefined && end === undefined
      ? []
      : [`${item.metric} is a point and must not carry a period`];
  if (start === undefined || end === undefined)
    return [`${item.metric} is a flow and needs period_start and period_end`];
  if (!isInstant(start) || !isInstant(end))
    return [`period ${start}/${end} is not two UTC instants in whole seconds`];
  if (start >= end) return [`period ${start}/${end} is empty or reversed`];
  return item.release.value_as_of === end
    ? []
    : [`value_as_of ${item.release.value_as_of} is not the end of period ${start}/${end}`];
}

/**
 * VERIFY "Check an item" step 8, I4 (SPEC 8): a correction is released after
 * the item it replaces, so that the latest `released_at` is the latest
 * revision, and keeps its `value_as_of` and period. One with a later
 * `value_as_of` releases what was missing when the item it replaces repeated an
 * earlier release; that it did takes the series (`seriesProblems`, S4). A
 * withdrawal takes back what it replaces, so it always keeps them.
 */
export function correctionKeepErrors(
  item: Pick<CadfItem, "item_id" | "period_start" | "period_end" | "release" | "withdrawn">,
  replaced: Pick<CadfItem, "item_id" | "period_start" | "period_end" | "release">,
): string[] {
  const errors: string[] = [];
  if (
    (item.withdrawn || item.release.value_as_of <= replaced.release.value_as_of) &&
    (item.release.value_as_of !== replaced.release.value_as_of ||
      item.period_start !== replaced.period_start ||
      item.period_end !== replaced.period_end)
  )
    errors.push(
      `correction ${item.item_id} changed the value_as_of or period of ${replaced.item_id}`,
    );
  const order = compareInstants(item.release.released_at, replaced.release.released_at);
  if (order !== null && order <= 0)
    errors.push(
      `correction ${item.item_id} was released at ${item.release.released_at}, not after ${replaced.item_id} at ${replaced.release.released_at}`,
    );
  return errors;
}

/**
 * VERIFY "Check a snapshot" steps 2 and 3: every item belongs to the
 * snapshot (declaration, key, methodology hash, `as_of`, revision), and the
 * tree rebuilt from the items in item id order has the declaration's size and
 * root, each item at its `leaf_index`.
 */
export function snapshotRootErrors(s: ArchiveSnapshot): string[] {
  const errors: string[] = [];
  const leaves: string[] = [];
  const ids = new Set<string>();
  const repeated = s.items.find((i) => ids.size === ids.add(i.item_id).size)?.item_id;
  if (repeated !== undefined) errors.push(`item ${repeated} is listed more than once`);
  const sorted = [...s.items].sort((x, y) => compareItemIds(x.item_id, y.item_id));
  for (const [i, item] of sorted.entries()) {
    const anchor = item.evidence.anchor;
    if (!anchor) {
      errors.push(`${item.item_id} has no anchor`);
      continue;
    }
    if (anchor.leaf_index !== String(i)) {
      errors.push(
        `${item.item_id} has leaf_index ${anchor.leaf_index}; by item id order it is ${i}`,
      );
    }
    if (anchor.contract_id !== s.declaration.contract_id)
      errors.push(`${item.item_id} names declaration ${anchor.contract_id}`);
    if (item.signature?.key_id !== s.signing_key_id)
      errors.push(
        `${item.item_id} is signed by ${item.signature?.key_id}, the snapshot says ${s.signing_key_id}`,
      );
    if (item.evidence.methodology_sha256 !== s.methodology_sha256)
      errors.push(`${item.item_id} names another methodology hash`);
    if (item.as_of !== s.as_of)
      errors.push(`${item.item_id} as_of ${item.as_of} is not the snapshot's ${s.as_of}`);
    const rev = parseRevision(item.item_id);
    if (rev && String(rev.revision) !== s.revision)
      errors.push(`${item.item_id} is not a revision ${s.revision} id`);
    try {
      leaves.push(itemLeafHash(item, anchor.leaf_salt));
    } catch (e) {
      errors.push(`${item.item_id}: ${errorText(e)}`);
    }
  }
  if (String(leaves.length) !== s.declaration.tree_size) {
    errors.push(
      `the items make ${leaves.length} leaves; the declaration says tree_size ${s.declaration.tree_size}`,
    );
  } else if (errors.length === 0) {
    const root = merkleRoot(leaves);
    if (root !== s.declaration.merkle_root) {
      errors.push(
        `root rebuilt from the items is ${root}; the declaration says ${s.declaration.merkle_root}`,
      );
    }
  }
  return errors;
}

/**
 * VERIFY "Check a snapshot" step 4, for the snapshot at `index` of an archive:
 * revisions run 1, 2, ... in order, each `supersedes` the one before
 * (revision 1 nothing), `as_of` is the archive's, and the snapshot has items.
 */
export function snapshotChainErrors(
  asOf: string,
  s: ArchiveSnapshot,
  index: number,
  previous: ArchiveSnapshot | null,
): string[] {
  const errors: string[] = [];
  if (s.revision !== String(index + 1))
    errors.push(
      `snapshot ${index + 1} has revision ${s.revision}; revisions run 1, 2, ... in order`,
    );
  if (s.as_of !== asOf) errors.push(`as_of ${s.as_of} is not ${asOf}`);
  const expectSupersedes = previous ? previous.declaration.contract_id : null;
  if (s.declaration.supersedes !== expectSupersedes) {
    errors.push(
      expectSupersedes === null
        ? "revision 1 supersedes nothing"
        : `supersedes ${s.declaration.supersedes ?? "nothing"}, expected revision ${previous?.revision}'s ${expectSupersedes}`,
    );
  }
  if (s.items.length === 0) errors.push("a snapshot has at least one item");
  return errors;
}

/**
 * VERIFY "Check a snapshot" step 4, the correction chain (SPEC 8): each item
 * of a revision 2 or later snapshot `replaces` the latest of `previous` (the
 * earlier revisions, in order) for the same series, and nothing when none has
 * the series. Without this, a correction that skips a revision leaves two
 * revisions of one value effective at once. Also the replaced item's own check
 * (VERIFY "Check an item" step 8, I4; SPEC 8).
 */
export function snapshotCorrectionErrors(
  s: ArchiveSnapshot,
  previous: readonly ArchiveSnapshot[],
): string[] {
  if (previous.length === 0) return [];
  const latest = new Map<string, CadfItem>();
  for (const p of previous)
    for (const item of p.items) {
      const rev = parseRevision(item.item_id);
      if (rev) latest.set(rev.base, item);
    }
  const errors: string[] = [];
  for (const item of s.items) {
    const rev = parseRevision(item.item_id);
    if (!rev) continue;
    const expected = latest.get(rev.base);
    if (expected === undefined) {
      if (item.replaces !== undefined)
        errors.push(`${item.item_id} replaces ${item.replaces}, which no earlier revision holds`);
      continue;
    }
    if (item.replaces !== expected.item_id)
      errors.push(
        `${item.item_id} replaces ${item.replaces ?? "nothing"}; the latest earlier revision is ${expected.item_id}`,
      );
    errors.push(...correctionKeepErrors(item, expected));
  }
  return errors;
}

/**
 * Binds a served item to the archived snapshot its anchor names: the anchor
 * carries the declaration's root, tree size, update id, record time and mode,
 * the snapshot is archived under the item's `as_of`, and the archive holds an
 * identical item (same canonical JSON) under the same id.
 */
export function itemDeclarationErrors(
  item: CadfItem,
  canonical: string,
  snapshot: ArchiveSnapshot,
  archivedAs: string,
): string[] {
  const anchor = item.evidence.anchor;
  if (!anchor) return ["item has no anchor"];
  const asOf = item.as_of;
  const d = snapshot.declaration;
  const errors: string[] = [];
  if (anchor.contract_id !== d.contract_id)
    errors.push(`anchor names declaration ${anchor.contract_id}, not ${d.contract_id}`);
  if (archivedAs !== asOf) errors.push(`its declaration is archived under ${archivedAs}`);
  if (anchor.merkle_root !== d.merkle_root)
    errors.push(`wrong root: anchor names ${anchor.merkle_root}, the declaration ${d.merkle_root}`);
  if (anchor.tree_size !== d.tree_size)
    errors.push(`tree_size ${anchor.tree_size} is not the declaration's ${d.tree_size}`);
  if (
    anchor.update_id !== d.update_id ||
    anchor.record_time !== d.record_time ||
    anchor.mode !== d.mode
  ) {
    errors.push("anchor update_id, record_time or mode differs from the declaration");
  }
  const archived = snapshot.items.find((x) => x.item_id === item.item_id);
  if (!archived) errors.push(`not among the archived items of ${asOf} r${snapshot.revision}`);
  else if (canonicalize(archived) !== canonical)
    errors.push("differs from the archived item with the same id");
  return errors;
}
