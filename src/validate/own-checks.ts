/**
 * An item's own checks (VERIFY "Check an item": id, correction, signature,
 * anchor, release, methodology, kind and period, profile): everything about an item but its
 * binding to a snapshot and the log. One definition for the validator and the
 * consumer.
 */
import { verifyItemAnchor } from "../core/item.js";
import type { CadfItem, SigningKey } from "../core/types.js";
import type { Methodology } from "../publisher/types.js";
import {
  correctionErrors,
  itemIdErrors,
  itemPeriodErrors,
  itemSignatureErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  methodologyHashErrors,
  releaseErrors,
} from "./checks.js";
import { checkItemProfile, type ProfileCheck, type ProfileDefinition } from "./profiles.js";

/** A methodology an item cites as read, with its hash, or why it could not be read. */
export type MethodologyRead =
  | { readonly ok: true; readonly methodology: Methodology; readonly sha256: string }
  | { readonly ok: false; readonly problem: string };

export interface OwnChecks {
  readonly id: readonly string[];
  /** Null when the item is no correction. */
  readonly correction: readonly string[] | null;
  readonly signature: readonly string[];
  readonly anchor: readonly string[];
  readonly release: readonly string[];
  /**
   * Null when not read because the signature failed: the URL comes from the
   * item, and an unsigned one must not make the checker request it.
   */
  readonly methodology: {
    /** Why it could not be read, or null. */
    readonly unreadable: string | null;
    /** The methodology document's own problems (another feed's), when the hash matched. */
    readonly document: readonly string[];
    /** The hash mismatch, or else the metric missing from the methodology. */
    readonly item: readonly string[];
  } | null;
  /**
   * The kind and period against the methodology entry (VERIFY step 8, I1 to
   * I3). Null when not checked: the methodology was not read or does not
   * hash to the item's hash.
   */
  readonly period: readonly string[] | null;
  readonly profile: ProfileCheck;
}

export interface OwnCheckContext {
  readonly feedId: string;
  readonly keys: ReadonlyMap<string, SigningKey>;
  readonly profiles: ReadonlyMap<string, ProfileDefinition>;
  readonly methodology: (cited: CitedMethodology) => Promise<MethodologyRead>;
}

/** What an item says of its methodology: where it was served, and the hash that identifies it. */
export type CitedMethodology = Pick<CadfItem["evidence"], "methodology" | "methodology_sha256">;

/**
 * The URL of the publisher's own copy of the methodology at `cited`: the same
 * file name beside discovery's `methodology_url`. The two are one URL unless
 * the publisher moved. Null when `cited` names no file.
 */
function copyUrl(cited: string, methodologyUrl: string): string | null {
  try {
    const { pathname, search } = new URL(cited);
    const name = pathname.slice(pathname.lastIndexOf("/") + 1);
    return name === "" ? null : new URL(`./${name}${search}`, methodologyUrl).href;
  } catch {
    return null;
  }
}

/**
 * The methodology an item cites. Its hash identifies it, so any copy with
 * that hash is it (VERIFY "Check an item" step 7): the one beside discovery's
 * `methodology_url` first, which a move to another domain keeps, then the one at
 * the URL in the item.
 */
export async function findMethodology(
  cited: CitedMethodology,
  methodologyUrl: string,
  readCopy: (url: string) => Promise<MethodologyRead>,
  read = readCopy,
): Promise<MethodologyRead> {
  const copy = copyUrl(cited.methodology, methodologyUrl);
  if (copy !== null && copy !== cited.methodology) {
    const m = await readCopy(copy);
    if (m.ok && m.sha256 === cited.methodology_sha256) return m;
  }
  return read(cited.methodology);
}

export async function ownItemChecks(item: CadfItem, context: OwnCheckContext): Promise<OwnChecks> {
  const signature = itemSignatureErrors(item, context.keys);
  const inclusion = verifyItemAnchor(item);
  const m = signature.length === 0 ? await methodologyChecks(item, context) : null;
  return {
    id: itemIdErrors(item, context.feedId),
    correction: correctionErrors(item),
    signature,
    anchor: inclusion.ok ? [] : [`wrong root: ${inclusion.reason}`],
    release: releaseErrors(item),
    methodology: m?.checks ?? null,
    period: m?.period ?? null,
    profile: checkItemProfile(item, context.profiles),
  };
}

/** The last result of `documentErrors` per document, and what it was checked against. */
const checkedDocuments = new WeakMap<
  Methodology,
  { feedId: string; profiles: readonly ProfileDefinition[]; errors: readonly string[] }
>();

/**
 * `methodologyDocumentErrors`, once per document as read: every item of a
 * snapshot cites the same one, and the check reads all its entries.
 */
function documentErrors(
  m: Methodology,
  { feedId, profiles }: Pick<OwnCheckContext, "feedId" | "profiles">,
): readonly string[] {
  const definitions = [...profiles.values()];
  const last = checkedDocuments.get(m);
  if (
    last?.feedId === feedId &&
    last.profiles.length === definitions.length &&
    last.profiles.every((p, i) => p === definitions[i])
  )
    return last.errors;
  const errors = methodologyDocumentErrors(m, { feedId, profiles });
  checkedDocuments.set(m, { feedId, profiles: definitions, errors });
  return errors;
}

async function methodologyChecks(
  item: CadfItem,
  context: OwnCheckContext,
): Promise<{ checks: NonNullable<OwnChecks["methodology"]>; period: string[] | null }> {
  const m = await context.methodology(item.evidence);
  if (!m.ok) return { checks: { unreadable: m.problem, document: [], item: [] }, period: null };
  const hash = methodologyHashErrors(item, m.sha256);
  if (hash.length > 0)
    return { checks: { unreadable: null, document: [], item: hash }, period: null };
  return {
    checks: {
      unreadable: null,
      document: documentErrors(m.methodology, context),
      item: methodologyErrors(item, m.methodology),
    },
    period: itemPeriodErrors(item, m.methodology),
  };
}

/** The methodology check's problems, in one list. */
export function methodologyProblems(m: NonNullable<OwnChecks["methodology"]>): string[] {
  return m.unreadable !== null ? [m.unreadable] : [...m.document, ...m.item];
}

/** True when every own check passed (a profile that is not known does not fail). */
export function ownChecksPassed(c: OwnChecks): boolean {
  return (
    c.id.length === 0 &&
    (c.correction?.length ?? 0) === 0 &&
    c.signature.length === 0 &&
    c.anchor.length === 0 &&
    c.release.length === 0 &&
    c.methodology !== null &&
    methodologyProblems(c.methodology).length === 0 &&
    (c.period?.length ?? 0) === 0 &&
    (!c.profile.known || c.profile.errors.length === 0)
  );
}
