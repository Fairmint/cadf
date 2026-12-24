/**
 * The optional on-ledger check of `cadf validate --ledger` (SPEC.md section
 * 12, step 7): is the declaration that commits a snapshot (the feed's head)
 * active, and does it name the root, methodology hash and
 * signing key the feed serves?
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
import {
  type ArchiveDeclaration,
  type ArchiveSnapshot,
  type DeclarationHistory,
  type DiscoveryDocument,
  type LogHead,
  readsSpecVersion,
  SPEC_VERSION,
} from "../core/types.js";
import { sameInstant } from "../internal/time.js";
import { errorText, isRecord } from "../internal/util.js";
import type { Methodology } from "../publisher/types.js";
import { KNOWN_DECLARATION_PACKAGES } from "./packages.js";

/**
 * The platform's `fetch`, looked up and called as a method of `globalThis` on
 * every request. A detached copy (`const f = fetch; f(url)`) throws "Illegal
 * invocation" in browsers and some runtimes, and a copy taken once would miss a
 * `fetch` installed or replaced later.
 */
export const platformFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** One request's signal: its deadline, and whichever of the caller's signals there are. */
export function requestSignal(
  timeoutMs: number,
  ...signals: readonly (AbortSignal | undefined)[]
): AbortSignal {
  const given = signals.filter((x) => x !== undefined);
  return AbortSignal.any([AbortSignal.timeout(timeoutMs), ...given]);
}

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
  /**
   * The snapshot revision as a decimal string, as parsed; null on a
   * declaration created before 0.6.0. Every check that judges a declaration
   * fails a null revision.
   */
  revision: string | null;
  supersedes: string | null;
  /**
   * The declaration's log (SPEC.md 5.7), as parsed; null for one created
   * without it. Every check that judges a declaration fails a null history.
   */
  history: DeclarationHistory | null;
}

/**
 * The update that created a declaration, as a reader that sees it reads it
 * (route A). Absent when the fetcher cannot read it: a disclosure check, or
 * an update the participant pruned.
 */
export interface CreatedIn {
  update_id: string;
  record_time: string;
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
      /**
       * The parties that signed the contract, as the ledger names them, or null
       * when a released package's own `CadfDeclaration_Check` returned it (a
       * disclosure check: that package has the publisher sign). The contract's
       * `publisher` field alone does not say who signed it: another package can
       * have a template of the same name. A fetcher that reads the contract
       * gives the parties; a match needs the publisher alone.
       */
      signatories: readonly string[] | null;
      declaration: LedgerDeclaration;
      /** Its create's update id and record time, when the fetcher reads them. */
      created?: CreatedIn;
      /** Notes on the check that do not fail it (a disclosure check that had to retry). */
      warnings?: string[];
    }
  | {
      status: "archived";
      template_id: string;
      /**
       * Its create arguments and update, while the participant can still read
       * them (route A, until it prunes the archive's offset).
       */
      declaration?: LedgerDeclaration;
      /** As on an active one; needed with `declaration`. */
      signatories?: readonly string[] | null;
      created?: CreatedIn;
      warnings?: string[];
    }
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
   * What the feed serves for it: the archive's declaration reference, or the
   * log document's head. The validator always passes it; the disclosure
   * fetcher needs it (the blob to disclose).
   */
  declaration?: DisclosureReference;
  /** Aborts when the caller stops waiting; a fetcher that can cancel its request should. */
  signal?: AbortSignal;
}

/** The members of a served declaration reference that disclose it. */
export type DisclosureReference = Pick<
  ArchiveDeclaration,
  "created_event_blob" | "template_id" | "synchronizer_id"
>;

/** An active declaration a reader sees, as `listActiveDeclarations` returns it. */
export interface ListedDeclaration {
  contract_id: string;
  template_id: string;
  declaration: LedgerDeclaration;
}

export interface DeclarationFetcher {
  /**
   * True when `fetchDeclaration` reads an archived declaration's create (route
   * A): the validator then checks each archived snapshot's declaration and the
   * head's `previous` against the log while the participant still holds them.
   */
  readonly readsArchived?: boolean;
  /** Looks a declaration up by contract id. */
  fetchDeclaration(contractId: string, context: DeclarationContext): Promise<DeclarationLookup>;
  /**
   * Every active declaration of `feed_id` that `publisher_party` signed and the
   * reader sees (route A only: a disclosure check cannot list contracts). Absent when the fetcher cannot
   * list, and the fork check is then not run.
   */
  listActiveDeclarations?(context: {
    publisher_party: string;
    feed_id: string;
    /** As `DeclarationContext.signal`. */
    signal?: AbortSignal;
  }): Promise<ListedDeclaration[]>;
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

/** An Optional in the verbose JSON API: null or absent, a value, or `{ "Some": value }`. */
function optional(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  return isRecord(v) && "Some" in v ? v.Some : v;
}

function parseHistory(raw: unknown): DeclarationHistory | null {
  const h = optional(raw);
  if (h === null) return null;
  if (!isRecord(h)) throw new LedgerError("declaration history is not a record");
  // The JSON API writes a Daml Int as a decimal string; accept a safe number too.
  const size = typeof h.size === "number" && Number.isSafeInteger(h.size) ? String(h.size) : h.size;
  if (typeof size !== "string" || !/^[1-9][0-9]*$/.test(size))
    throw new LedgerError("declaration history.size is not a positive integer");
  const previous = optional(h.previous);
  if (previous !== null && typeof previous !== "string")
    throw new LedgerError("declaration history.previous is not a contract id");
  return { size, root: str(h, "root"), previous };
}

function parseRevision(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  // The JSON API writes a Daml Int as a decimal string; accept a safe number too.
  const r = typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw) : raw;
  if (typeof r !== "string" || !/^[1-9][0-9]*$/.test(r))
    throw new LedgerError("declaration revision is not a positive integer");
  return r;
}

/** Normalizes a verbose JSON API v2 `createArgument` of `CadfDeclaration`. */
export function parseDeclarationArgument(arg: unknown): LedgerDeclaration {
  if (!isRecord(arg)) throw new LedgerError("createArgument is not a record");
  const mode = arg.mode;
  const modeTag = isRecord(mode) && typeof mode.tag === "string" ? mode.tag : mode;
  if (modeTag !== "Root" && modeTag !== "Full")
    throw new LedgerError("declaration mode is not Root or Full");
  const supersedes = optional(arg.supersedes);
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
    revision: parseRevision(arg.revision),
    supersedes,
    history: parseHistory(arg.history),
  };
}

/**
 * The ledger's template id against the released packages, the discovery pin
 * and the template id the feed serves. `found` is null when a disclosure
 * check confirmed the contract without saying which package created it.
 */
export function templateErrors(
  found: string | null,
  served: string | undefined,
  discovery: DiscoveryDocument,
): string[] {
  const t = discovery.declaration_template;
  if (found === null) {
    // A disclosure check runs a released package's choice, which says nothing of the
    // package that created the declaration: only a served template_id, sent with the
    // disclosed contract, has the ledger confirm that.
    return [
      `the declaration's package is not confirmed (${t.package_id !== null ? `discovery pins ${t.package_id}` : "it must be a released cadf-declaration"}): the feed serves no template_id, so the disclosure check does not confirm which package created it; read the declaration as the publisher or an observer instead`,
    ];
  }
  const errors: string[] = [];
  const [pkg, ...rest] = found.split(":");
  const template = rest.join(":");
  if (template !== t.template) errors.push(`template ${found} is not ${t.template}`);
  const released = KNOWN_DECLARATION_PACKAGES.some(
    (p) => p.package_name === t.package_name && p.template === t.template && p.package_id === pkg,
  );
  // Any release passes, not only the pinned one: after an upgrade, earlier declarations keep the
  // package that created them. The pin itself does not make a package released: the feed serves it.
  if (!released)
    errors.push(
      `package id ${pkg} is not a released cadf-declaration that this validator knows (a newer version may)`,
    );
  if (served !== undefined && served !== found)
    errors.push(`template_id ${served} is not the ledger's ${found}`);
  return errors;
}

/** The contract must be signed by the publisher alone, whatever its `publisher` field says. */
export function signatoryErrors(
  signatories: readonly string[] | null | undefined,
  publisher: string,
): string[] {
  if (signatories === null) return [];
  if (signatories === undefined) return ["the ledger lookup does not say who signed it"];
  return signatories.length === 1 && signatories[0] === publisher
    ? []
    : [`it is signed by ${signatories.join(", ") || "nobody"}, not by the publisher ${publisher}`];
}

/** A feed goes on across versions, so a declaration need not have discovery's, but one this library reads (SPEC.md 13). */
function specVersionErrors(x: LedgerDeclaration): string[] {
  return readsSpecVersion(x.specVersion)
    ? []
    : [
        `specVersion ${x.specVersion}; this validator reads ${SPEC_VERSION} and the later versions of the same major`,
      ];
}

function historyText(h: DeclarationHistory | null): string {
  return h === null ? "none" : `size ${h.size}, root ${h.root}, previous ${h.previous ?? "none"}`;
}

function historyMatchErrors(
  ledger: DeclarationHistory | null,
  served: DeclarationHistory | null,
): string[] {
  if (ledger === null) return ["the declaration has no history; every declaration carries one"];
  const same =
    ledger === null || served === null
      ? ledger === served
      : ledger.size === served.size &&
        ledger.root === served.root &&
        ledger.previous === served.previous;
  return same ? [] : [`history (${historyText(ledger)}) is not the served ${historyText(served)}`];
}

/**
 * The create's update id and record time against the served ones, when the
 * fetcher read them (route B cannot: VERIFY route B says so).
 */
function createdMatchErrors(
  created: CreatedIn | undefined,
  served: Pick<LogHead, "update_id" | "record_time">,
): string[] {
  if (created === undefined) return [];
  const errors: string[] = [];
  if (created.update_id !== served.update_id)
    errors.push(`update id ${created.update_id} is not the served ${served.update_id}`);
  if (!sameInstant(created.record_time, served.record_time))
    errors.push(`record time ${created.record_time} is not the served ${served.record_time}`);
  return errors;
}

/** What a match takes from a lookup: an active one, or an archived one whose create was read. */
export type FoundDeclaration = Pick<
  ActiveDeclaration,
  "template_id" | "declaration" | "created"
> & {
  /** As on the lookup. One that is not given fails the match. */
  signatories?: ActiveDeclaration["signatories"];
};

/**
 * Compares the head read from the ledger with the log document's `head`
 * (VERIFY route A steps 2 and 3, route B step 1): template and package,
 * signatory, publisher, feed, specification version, mode, root, `history`, and when the fetcher
 * read them the create's update id and record time. Returns the mismatches.
 */
export function headMatchErrors(
  found: FoundDeclaration,
  head: LogHead,
  feedId: string,
  discovery: DiscoveryDocument,
): string[] {
  const x = found.declaration;
  const errors = [
    ...templateErrors(found.template_id, head.template_id, discovery),
    ...signatoryErrors(found.signatories, discovery.publisher.party_id),
  ];
  if (x.publisher !== discovery.publisher.party_id)
    errors.push("publisher is not the discovery document's party");
  if (x.feedId !== feedId) errors.push(`feedId ${x.feedId} is not ${feedId}`);
  errors.push(...specVersionErrors(x));
  if (x.mode.toLowerCase() !== head.mode) errors.push(`mode ${x.mode} is not ${head.mode}`);
  if (x.merkleRoot !== head.merkle_root)
    errors.push(`wrong root: ledger has ${x.merkleRoot}, the log's head ${head.merkle_root}`);
  errors.push(...historyMatchErrors(x.history, head.history));
  errors.push(...createdMatchErrors(found.created, head));
  return errors;
}

/** What a fetcher found for an active declaration. */
export type ActiveDeclaration = Extract<DeclarationLookup, { status: "active" }>;

/**
 * Compares a declaration read from the ledger with the archived snapshot
 * that names it and the discovery document: template and package,
 * signatory, publisher, feed, `as_of`, specification version, root,
 * methodology hash, signing key, mode,
 * `supersedes`, `history`, in full mode the items, and when the fetcher read
 * them the create's update id and record time (the anchor's). The specification
 * version must be that of `methodology`, the one the snapshot names; without
 * it, any that this library reads passes. Returns the
 * mismatches; an empty list is a match.
 */
export function declarationMatchErrors(
  found: FoundDeclaration,
  snapshot: ArchiveSnapshot,
  discovery: DiscoveryDocument,
  methodology?: Pick<Methodology, "spec_version"> | null,
): string[] {
  const s = snapshot;
  const errors = [
    ...templateErrors(found.template_id, s.declaration.template_id, discovery),
    ...signatoryErrors(found.signatories, discovery.publisher.party_id),
  ];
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
  if (!methodology) errors.push(...specVersionErrors(x));
  else if (x.specVersion !== methodology.spec_version)
    errors.push(
      `specVersion ${x.specVersion} is not ${methodology.spec_version}, that of the snapshot's methodology`,
    );
  if (x.mode.toLowerCase() !== s.declaration.mode)
    errors.push(`mode ${x.mode} is not ${s.declaration.mode}`);
  if (x.revision === null)
    errors.push("the declaration has no revision; every declaration carries one");
  else if (x.revision !== s.revision) errors.push(`revision ${x.revision} is not ${s.revision}`);
  if (x.supersedes !== s.declaration.supersedes)
    errors.push(
      `supersedes ${x.supersedes ?? "nothing"} is not ${s.declaration.supersedes ?? "nothing"}`,
    );
  errors.push(...historyMatchErrors(x.history, s.declaration.history ?? null));
  errors.push(...createdMatchErrors(found.created, s.declaration));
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
