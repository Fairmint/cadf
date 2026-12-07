/**
 * The optional on-ledger check of `cadf validate --ledger` (SPEC.md section
 * 12, step 5): is each declaration still active, and does it name the root,
 * methodology hash and signing key the feed serves?
 *
 * `DeclarationFetcher` is the pluggable part; `jsonApiDeclarationFetcher`
 * and `disclosureDeclarationFetcher` read the Canton Ledger JSON API v2.
 * `declarationMatchErrors` compares what a fetcher found with the archived
 * snapshot, so a consumer can confirm a synced snapshot the same way.
 */

import { utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { compareItemIds, fullModeEntry, hashedText } from "../core/item.js";
import { leafHash, merkleRoot } from "../core/merkle.js";
import type { ArchiveDeclaration, ArchiveSnapshot, DiscoveryDocument } from "../core/types.js";
import { sameInstant } from "../internal/time.js";
import { errorText, isRecord } from "../internal/util.js";
import { KNOWN_DECLARATION_PACKAGES } from "./packages.js";

/**
 * The platform's `fetch`, looked up and called as a method of `globalThis` on
 * every request. A detached copy (`const f = fetch; f(url)`) throws "Illegal
 * invocation" in browsers and some runtimes, and a copy taken once would miss a
 * `fetch` installed or replaced later.
 */
export const platformFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** The `CadfDeclaration` create arguments, normalized. */
export interface LedgerDeclaration {
  publisher: string;
  observers: string[];
  feedId: string;
  asOf: string;
  specVersion: string;
  profiles: string[];
  methodologyHash: string;
  mode: "Root" | "Full";
  merkleRoot: string;
  items: string[];
  signingKeyId: string;
  supersedes: string | null;
}

export type DeclarationLookup =
  | {
      status: "active";
      /**
       * The contract's template id in package-id form, or null when the
       * ledger confirmed the contract without saying which package created it
       * (a disclosure check of a declaration the feed serves no `template_id`
       * for).
       */
      template_id: string | null;
      declaration: LedgerDeclaration;
      /** Notes on the check that do not fail it (a disclosure check that had to retry). */
      warnings?: string[];
    }
  | { status: "archived"; template_id: string }
  | { status: "not_found" }
  /**
   * The ledger refused a disclosure check of the contract: it is archived,
   * unknown on that synchronizer, or the served blob does not match its
   * contract id. A check by disclosure cannot tell these apart.
   */
  | { status: "rejected"; reason: string }
  /**
   * The declaration could not be checked this way, through no fault of the
   * declaration: a disclosure check the participants cannot run because one of
   * them (normally the publisher's) has not vetted the released package the
   * check names (`CADF_CHECK_PACKAGES`). Only the publisher can change that; the
   * validator reports the declaration as not checked.
   */
  | { status: "uncheckable"; reason: string };

/** What the validator knows about a declaration when it looks it up. */
export interface DeclarationContext {
  /** The publisher party from discovery, the default party to read as. */
  publisher_party: string;
  /**
   * The declaration reference the archive serves for it. The validator always
   * passes it; the disclosure fetcher needs it (the blob to disclose).
   */
  declaration?: ArchiveDeclaration;
}

export interface DeclarationFetcher {
  /** Looks a declaration up by contract id. */
  fetchDeclaration(contractId: string, context: DeclarationContext): Promise<DeclarationLookup>;
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerError";
  }
}

function str(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string") throw new LedgerError(`declaration field ${k} is not text`);
  return v;
}
function strList(o: Record<string, unknown>, k: string): string[] {
  const v = o[k];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new LedgerError(`declaration field ${k} is not a list of text`);
  }
  return v as string[];
}

/** Normalizes a verbose JSON API v2 `createArgument` of `CadfDeclaration`. */
export function parseDeclarationArgument(arg: unknown): LedgerDeclaration {
  if (!isRecord(arg)) throw new LedgerError("createArgument is not a record");
  const mode = arg.mode;
  const modeTag = isRecord(mode) && typeof mode.tag === "string" ? mode.tag : mode;
  if (modeTag !== "Root" && modeTag !== "Full")
    throw new LedgerError("declaration mode is not Root or Full");
  let supersedes: unknown = arg.supersedes ?? null;
  // Optional encodings: null / value, or a nested `{ "Some": value }` form.
  if (isRecord(supersedes) && "Some" in supersedes) supersedes = supersedes.Some;
  if (supersedes !== null && typeof supersedes !== "string") {
    throw new LedgerError("declaration supersedes is not a contract id");
  }
  return {
    publisher: str(arg, "publisher"),
    observers: strList(arg, "observers"),
    feedId: str(arg, "feedId"),
    asOf: str(arg, "asOf"),
    specVersion: str(arg, "specVersion"),
    profiles: strList(arg, "profiles"),
    methodologyHash: str(arg, "methodologyHash"),
    mode: modeTag,
    merkleRoot: str(arg, "merkleRoot"),
    items: strList(arg, "items"),
    signingKeyId: str(arg, "signingKeyId"),
    supersedes,
  };
}

/** What a fetcher found for an active declaration. */
export type ActiveDeclaration = Extract<DeclarationLookup, { status: "active" }>;

/**
 * Compares an active declaration read from the ledger with the archived
 * snapshot that names it and the discovery document: template and package,
 * publisher, feed, `as_of`, root, methodology hash, signing key, mode,
 * `supersedes`, and in full mode the items. Returns the mismatches; an empty
 * list is a match.
 */
export function declarationMatchErrors(
  found: Pick<ActiveDeclaration, "template_id" | "declaration">,
  snapshot: ArchiveSnapshot,
  discovery: DiscoveryDocument,
): string[] {
  const s = snapshot;
  const t = discovery.declaration_template;
  const errors: string[] = [];
  if (found.template_id === null) {
    // A disclosure check runs a released package's choice, which says nothing of the
    // package that created the declaration: only a served template_id, sent with the
    // disclosed contract, has the ledger confirm that.
    errors.push(
      `the declaration's package is not confirmed (${t.package_id !== null ? `discovery pins ${t.package_id}` : "it must be a released cadf-declaration"}): the archive serves no template_id, so the disclosure check does not confirm which package created it; read the declaration as the publisher or an observer instead`,
    );
  } else {
    const [pkg, ...rest] = found.template_id.split(":");
    const template = rest.join(":");
    if (template !== t.template) errors.push(`template ${found.template_id} is not ${t.template}`);
    const released = KNOWN_DECLARATION_PACKAGES.some(
      (p) => p.package_name === t.package_name && p.template === t.template && p.package_id === pkg,
    );
    // The pin names the release the publisher creates under now. A publisher creates by package
    // name, so after an upgrade its earlier declarations keep the package that created them: any
    // known release passes too, as does the pin when this validator does not know it yet.
    if (pkg !== t.package_id && !released)
      errors.push(
        `package id ${pkg} is not ${t.package_id !== null ? `${t.package_id} or another released cadf-declaration` : "a released cadf-declaration"}`,
      );
    const servedTemplate = s.declaration.template_id;
    if (servedTemplate !== undefined && servedTemplate !== found.template_id)
      errors.push(`template_id ${servedTemplate} is not the ledger's ${found.template_id}`);
  }
  const x = found.declaration;
  if (x.publisher !== discovery.publisher.party_id)
    errors.push("publisher is not the discovery document's party");
  if (x.feedId !== s.items[0]?.feed_id) errors.push(`feedId ${x.feedId} differs`);
  if (!sameInstant(x.asOf, s.as_of)) errors.push(`asOf ${x.asOf} is not ${s.as_of}`);
  if (x.merkleRoot !== s.declaration.merkle_root)
    errors.push(
      `wrong root: ledger has ${x.merkleRoot}, the feed serves ${s.declaration.merkle_root}`,
    );
  if (x.methodologyHash !== s.methodology_sha256)
    errors.push("methodologyHash differs from the served methodology hash");
  if (x.signingKeyId !== s.signing_key_id)
    errors.push(`signingKeyId ${x.signingKeyId} is not ${s.signing_key_id}`);
  if (x.mode.toLowerCase() !== s.declaration.mode)
    errors.push(`mode ${x.mode} is not ${s.declaration.mode}`);
  if (x.supersedes !== s.declaration.supersedes)
    errors.push(
      `supersedes ${x.supersedes ?? "nothing"} is not ${s.declaration.supersedes ?? "nothing"}`,
    );
  if (x.mode === "Full") {
    const sorted = [...s.items].sort((a, b) => compareItemIds(a.item_id, b.item_id));
    const expected = sorted.map((it) =>
      fullModeEntry(it.evidence.anchor?.leaf_salt ?? "", hashedText(it)),
    );
    if (canonicalize(x.items.slice(0, expected.length)) !== canonicalize(expected))
      errors.push("full-mode items differ from the served items");
    try {
      const leaves = x.items.map((e) => {
        const colon = e.indexOf(":");
        return leafHash(e.slice(0, colon), utf8(e.slice(colon + 1)));
      });
      if (merkleRoot(leaves) !== x.merkleRoot)
        errors.push("full-mode items do not hash to the declared root");
    } catch (e) {
      errors.push(`full-mode items: ${errorText(e)}`);
    }
  } else if (x.items.length !== 0) {
    errors.push("a root-mode declaration carries items");
  }
  return errors;
}
