/**
 * Verifying what a feed serves (VERIFY.md "Check an item" and "Check a
 * snapshot"), with the same check functions as `cadf validate`
 * (`../validate/checks.ts`). An item is verified only when every check
 * passes: its signature under a discovery key valid at its anchor's record
 * time, its inclusion in the root its anchor names, and its methodology,
 * fetched from the URL it cites, hashing to the hash it carries.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize, type JsonValue } from "../core/canonical-json.js";
import { verifyItemAnchor } from "../core/item.js";
import type { ArchiveDocument, CadfItem, DiscoveryFeed } from "../core/types.js";
import type { Methodology } from "../publisher/types.js";
import {
  correctionErrors,
  itemDeclarationErrors,
  itemIdErrors,
  itemSignatureErrors,
  methodologyErrors,
  releaseProblems,
  snapshotChainErrors,
  snapshotRootErrors,
} from "../validate/checks.js";
import {
  bundledProfiles,
  checkItemProfile,
  type ProfileDefinition,
  profileRef,
} from "../validate/profiles.js";
import { validateDocument } from "../validate/schemas.js";
import { archiveUrl, type Discovery } from "./discovery.js";
import { type FetchOptions, fetchOf, getJson, isJsonObject } from "./http.js";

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

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function schemaProblems(kind: Parameters<typeof validateDocument>[0], value: unknown): string[] {
  return validateDocument(kind, value).map((e) => `schema: ${e.path || "/"} ${e.message}`);
}

/** A methodology fetched from the URL items cite, with its hash (SPEC.md 10), or why it could not be read. */
export type MethodologyFetch =
  | { readonly ok: true; readonly methodology: Methodology; readonly sha256: string }
  | { readonly ok: false; readonly problem: string };

/** Methodology documents by URL, each fetched once. */
export class MethodologyCache {
  private readonly docs = new Map<string, Promise<MethodologyFetch>>();

  constructor(private readonly options?: FetchOptions) {}

  get(url: string): Promise<MethodologyFetch> {
    let doc = this.docs.get(url);
    if (!doc) {
      doc = this.load(url);
      this.docs.set(url, doc);
    }
    return doc;
  }

  private async load(url: string): Promise<MethodologyFetch> {
    try {
      const got = await getJson(fetchOf(this.options), url);
      if (!got) return { ok: false, problem: `${url} answered 304 to an unconditional request` };
      const errors = schemaProblems("methodology", got.value);
      if (errors.length > 0) return { ok: false, problem: `${url}: ${errors.join("; ")}` };
      const methodology = got.value as unknown as Methodology;
      return { ok: true, methodology, sha256: sha256Hex(utf8(canonicalize(methodology))) };
    } catch (e) {
      // A failed read is retried on the next call.
      this.docs.delete(url);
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
  readonly item_id: string | null;
  /** The typed item, once it passed the served-item schema; null otherwise. */
  readonly item: CadfItem | null;
  /** Its canonical JSON, or null when it has none (a number, an unpaired surrogate). */
  readonly canonical: string | null;
  /** True when every check passed. */
  readonly ok: boolean;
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

function canonicalOf(raw: JsonValue): string | null {
  try {
    return canonicalize(raw);
  } catch {
    return null;
  }
}

/**
 * VERIFY.md "Check an item", every step: schema, id, inclusion, signature,
 * methodology (fetched once per URL through `context.methodologies`),
 * release block and profile. Never throws for a bad item; a methodology it
 * cannot read fails the methodology check.
 */
export async function verifyItem(
  raw: JsonValue,
  context: VerifyContext,
): Promise<ItemVerification> {
  const itemId = isJsonObject(raw) && typeof raw.item_id === "string" ? raw.item_id : null;
  const canonical = canonicalOf(raw);
  const schema = check(
    canonical === null
      ? ["not canonical JSON (a CADF document has no numbers and no unpaired surrogates)"]
      : schemaProblems("servedItem", raw),
  );
  if (schema.status === "fail") {
    return {
      item_id: itemId,
      item: null,
      canonical,
      ok: false,
      checks: {
        schema,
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
  const item = raw as unknown as CadfItem;
  const warnings: string[] = [];
  const anchor = verifyItemAnchor(item);
  const release = releaseProblems(item);
  warnings.push(...release.warnings);
  const profile = checkItemProfile(item, profilesFor(context.profiles));
  warnings.push(...profile.warnings);
  const m = await context.methodologies.get(item.evidence.methodology);
  const methodology = !m.ok
    ? [m.problem]
    : m.sha256 !== item.evidence.methodology_sha256
      ? [
          `methodology hash does not resolve: ${item.evidence.methodology} hashes to ${m.sha256}, the item says ${item.evidence.methodology_sha256}`,
        ]
      : [
          ...(m.methodology.feed_id === context.feed.feed_id
            ? []
            : [`methodology feed_id ${m.methodology.feed_id} is not ${context.feed.feed_id}`]),
          ...methodologyErrors(item, m.methodology),
        ];
  const checks = {
    schema,
    id: check([...itemIdErrors(item, context.feed.feed_id), ...(correctionErrors(item) ?? [])]),
    signature: check(itemSignatureErrors(item, context.discovery.keys)),
    inclusion: check(anchor.ok ? [] : [`wrong root: ${anchor.reason}`]),
    methodology: check(methodology),
    release: check(release.errors),
    profile: profile.known ? check(profile.errors) : SKIPPED,
  };
  return {
    item_id: itemId,
    item,
    canonical,
    ok: Object.values(checks).every((c) => c.status !== "fail"),
    checks,
    warnings,
  };
}

/** One snapshot of an archive date, checked. */
export interface SnapshotVerification {
  readonly revision: string;
  readonly contract_id: string;
  /** Revision chain and root rebuilt from the items and padding leaves. */
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/** A feed item bound to the archived snapshot its anchor names. */
export interface ItemBinding {
  readonly item_id: string | null;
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
  /** Problems with the document itself (unreadable, schema, feed id, date). */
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
 * declaration its anchor names. A problem with the document itself fails
 * every binding too. Never throws for a bad archive; an unreadable one fails.
 */
export async function verifyArchive(
  feed: DiscoveryFeed,
  date: string,
  context: Pick<VerifyContext, "discovery"> &
    Partial<Pick<VerifyContext, "methodologies" | "profiles">> &
    FetchOptions & { bind?: readonly JsonValue[] },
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
      item_id: isJsonObject(raw) && typeof raw.item_id === "string" ? raw.item_id : null,
      ok: false,
      problems: [`archive ${url} could not be checked`],
    })),
  });
  let value: JsonValue;
  try {
    const got = await getJson(fetchOf(context), url);
    if (!got) return unbound(`${url} answered 304 to an unconditional request`);
    value = got.value;
  } catch (e) {
    return unbound(errorText(e));
  }
  const schema = schemaProblems("archive", value);
  if (schema.length > 0) return unbound(`${url}: ${schema.join("; ")}`);
  const archive = value as unknown as ArchiveDocument;
  const problems: string[] = [];
  if (archive.feed_id !== feed.feed_id)
    problems.push(`feed_id ${archive.feed_id} is not ${feed.feed_id}`);
  if (archive.date !== date) problems.push(`date ${archive.date} is not the requested ${date}`);

  const itemContext: VerifyContext = {
    discovery: context.discovery,
    feed,
    methodologies:
      context.methodologies ?? new MethodologyCache(context.fetch ? { fetch: context.fetch } : {}),
    ...(context.profiles ? { profiles: context.profiles } : {}),
  };
  const snapshots: SnapshotVerification[] = [];
  for (const [i, s] of archive.snapshots.entries()) {
    const previous = i > 0 ? (archive.snapshots[i - 1] ?? null) : null;
    const errors = [...snapshotChainErrors(date, s, i, previous), ...snapshotRootErrors(s)];
    const checked = await Promise.all(
      s.items.map((item) => verifyItem(item as unknown as JsonValue, itemContext)),
    );
    for (const [k, v] of checked.entries()) {
      const id = s.items[k]?.item_id ?? `item ${k}`;
      for (const [name, c] of Object.entries(v.checks))
        for (const p of c.problems) errors.push(`${id}: ${name}: ${p}`);
      if (v.item && v.canonical !== null)
        for (const e of itemDeclarationErrors(v.item, v.canonical, s, date))
          errors.push(`${id}: ${e}`);
    }
    snapshots.push({
      revision: s.revision,
      contract_id: s.declaration.contract_id,
      ok: errors.length === 0,
      problems: errors,
    });
  }

  const bindings = bind.map((raw): ItemBinding => {
    const itemId = isJsonObject(raw) && typeof raw.item_id === "string" ? raw.item_id : null;
    const canonical = canonicalOf(raw);
    if (canonical === null || schemaProblems("servedItem", raw).length > 0)
      return {
        item_id: itemId,
        ok: false,
        problems: [...problems.map((p) => `archive: ${p}`), "not a served item"],
      };
    const item = raw as unknown as CadfItem;
    const contractId = item.evidence.anchor?.contract_id;
    const snapshot = archive.snapshots.find((s) => s.declaration.contract_id === contractId);
    if (!snapshot)
      return {
        item_id: itemId,
        ok: false,
        problems: [
          ...problems.map((p) => `archive: ${p}`),
          `declaration ${contractId ?? "(none)"} is not in the archive for ${date}`,
        ],
      };
    const verified = snapshots.find((s) => s.contract_id === contractId);
    const errors = [
      ...problems.map((p) => `archive: ${p}`),
      ...itemDeclarationErrors(item, canonical, snapshot, date),
    ];
    if (verified && !verified.ok)
      errors.push(`its snapshot r${snapshot.revision} fails its checks`);
    return { item_id: itemId, ok: errors.length === 0, problems: errors };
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
