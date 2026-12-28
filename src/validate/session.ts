/**
 * The state one `validateFeed` run shares between its checks: the report,
 * the HTTP client, and what it has read so far (keys, methodologies, items
 * by id, declarations by feed and contract id, archives by feed and `as_of`).
 * Also the two HTTP checks every document fetch goes through.
 */
import { canonicalize, type JsonValue, parseCountedJson } from "../core/canonical-json.js";
import {
  type ArchiveSnapshot,
  type CadfItem,
  type DiscoveryDocument,
  isLaterSpecVersion,
  type SigningKey,
  SPEC_VERSION,
} from "../core/types.js";
import {
  BodyTooLargeError,
  htmlHint,
  isInvalidUrlError,
  isRetryStatus,
  maxValuesOf,
  requestErrorText,
} from "../internal/request.js";
import { errorText, itemIdOf } from "../internal/util.js";
import type { Methodology } from "../publisher/types.js";
import { fetchHttpClient, type HttpClient, type HttpResponse } from "./http.js";
import type { RecordedKey } from "./keys.js";
import type { FeedLog, RecordedHead } from "./log.js";
import type { MethodologyRead } from "./own-checks.js";
import { bundledProfiles, type ProfileDefinition, profileRef } from "./profiles.js";
import { type AnchorStatus, type CheckId, Reporter, type SnapshotAnchor } from "./report.js";
import {
  type DocumentKind,
  type DocumentTypes,
  type ParsedKind,
  readDocument,
  schemaProblem,
  unknownMembers,
  validateDocument,
} from "./schemas.js";
import type { ValidateOptions } from "./validator.js";

export interface SeenItem {
  item: CadfItem;
  canonical: string;
  /**
   * How findings name this copy: the item id for the first copy of an id in
   * its feed, the id and where it was first served for another copy.
   */
  subject: string;
  /** Where it was served: page URLs and archive snapshots. */
  sources: string[];
}

export interface DeclarationEntry {
  feedId: string;
  asOf: string;
  snapshot: ArchiveSnapshot;
  /** Whether the snapshot's entry, history and proofs passed against the log. */
  inLog: boolean;
}

export interface MethodologyEntry {
  methodology: Methodology | null;
  sha256: string | null;
  /** The feeds whose id was checked against it, so each feed is reported once. */
  readonly feeds: Set<string>;
}

export class Session {
  readonly r: Reporter;
  readonly http: HttpClient;
  readonly profiles: Map<string, ProfileDefinition>;
  /**
   * Every distinct copy each feed served, by feed id and item id
   * (`itemKey`): a copy another feed serves under this feed's item id cannot
   * stand in for this feed's own and skip its checks.
   */
  readonly items = new Map<string, SeenItem[]>();
  /**
   * By feed id and contract id (`declarationKey`): another feed's archive
   * serving the same snapshot cannot replace this feed's entry and skip its checks.
   */
  readonly declarations = new Map<string, DeclarationEntry>();
  /** The on-ledger result of each snapshot, by feed id and contract id; the last one set stands. */
  private readonly anchors = new Map<
    string,
    Omit<SnapshotAnchor, "feed_id" | "as_of" | "revision" | "contract_id">
  >();
  /** The snapshots each archive read served, by feed id, then `as_of`. */
  readonly archives = new Map<string, Map<string, readonly ArchiveSnapshot[]>>();
  readonly methodologies = new Map<string, MethodologyEntry>();
  /** The methodologies the items of each feed cite, by hash, wherever a copy was read. */
  private readonly citedMethodologies = new Map<string, MethodologyRead & { ok: true }>();
  /** Each feed's log, by feed id, once its document verified. */
  readonly logs = new Map<string, FeedLog>();
  /** The recorded heads, each feed's replaced by the head this run verified. */
  heads: RecordedHead[];
  /** The recorded keys, with those this run accepted items under (`recordVerifiedHeads`). */
  recordedKeys: readonly RecordedKey[];
  /** By feed id, the ids of the keys that signed an item which passed every check. */
  readonly acceptedKeys = new Map<string, Set<string>>();
  /** Per feed id, why this run must not record its head (VERIFY "Check the log" step 4). */
  readonly headWithheld = new Map<string, string[]>();
  /** Signing keys by id, with the raw public key when it is usable. */
  readonly keys = new Map<string, { key: SigningKey; raw: Uint8Array | null }>();
  /** The discovery document's keys by id, as the item checks take them. */
  readonly publishedKeys = new Map<string, SigningKey>();
  /** The declarations whose full-mode items a ledger read compared with the archive. */
  readonly ledgerItemsRead = new Set<string>();
  readonly stats = { pages: 0, items: 0, snapshots: 0, declarations: 0, archives: 0 };
  discovery: DiscoveryDocument | null = null;
  /** The publisher base URL that `/keys/<id>` is under. */
  keysBase = "";
  /** `opts.baseUrl`, or the URL `opts.cns` resolved to. */
  baseUrl = "";
  /** False once a request got no answer, or one that says "later" (429, 502, 503, 504). */
  reachable = true;
  /** Times each feed's log was read again, by feed id (`refreshLog`). */
  readonly logRefreshes = new Map<string, number>();
  /** The log's size when each archive was last asked for, by feed id, then `as_of`. */
  readonly archiveReads = new Map<string, Map<string, number>>();
  /** The unknown members already warned of (`warnUnknown`). */
  private readonly unknownSeen = new Set<string>();
  /** The copies `checkItem` already reported on. */
  readonly checkedItems = new Set<SeenItem>();

  constructor(readonly opts: ValidateOptions) {
    this.baseUrl = opts.baseUrl ?? "";
    this.r = new Reporter(opts.verbose ?? false);
    this.http = opts.http ?? fetchHttpClient(opts.fetch ? { fetch: opts.fetch } : {});
    this.heads = [...(opts.recordedHeads ?? [])];
    this.recordedKeys = opts.recordedKeys ?? [];
    this.profiles = bundledProfiles();
    for (const p of opts.profiles ?? []) this.profiles.set(profileRef(p), p);
  }

  declaration(feedId: string, contractId: string): DeclarationEntry | undefined {
    return this.declarations.get(declarationKey(feedId, contractId));
  }

  setDeclaration(entry: DeclarationEntry): void {
    this.declarations.set(
      declarationKey(entry.feedId, entry.snapshot.declaration.contract_id),
      entry,
    );
  }

  /** Records whether the snapshot is anchored on Canton; a later call for it replaces the earlier. */
  anchor(
    entry: DeclarationEntry,
    anchored: AnchorStatus,
    detail: string,
    via?: "declaration" | "log",
  ): void {
    this.anchors.set(declarationKey(entry.feedId, entry.snapshot.declaration.contract_id), {
      anchored,
      detail,
      ...(via ? { via } : {}),
    });
  }

  /** Every snapshot with its result; one the on-ledger check never reached is `unchecked`. */
  snapshotAnchors(reason: string): SnapshotAnchor[] {
    return [...this.declarations.values()]
      .map((e): SnapshotAnchor => {
        const cid = e.snapshot.declaration.contract_id;
        return {
          feed_id: e.feedId,
          as_of: e.asOf,
          revision: e.snapshot.revision,
          contract_id: cid,
          ...(this.anchors.get(declarationKey(e.feedId, cid)) ?? {
            anchored: "unchecked",
            detail: reason,
          }),
        };
      })
      .sort(
        (a, b) =>
          a.feed_id.localeCompare(b.feed_id) ||
          a.as_of.localeCompare(b.as_of) ||
          Number(a.revision) - Number(b.revision),
      );
  }

  /** Keeps the feed's head from being recorded this run, for `reason`. */
  withholdHead(feedId: string, reason: string): void {
    const reasons = this.headWithheld.get(feedId);
    if (reasons) reasons.push(reason);
    else this.headWithheld.set(feedId, [reason]);
  }

  /**
   * Throws when the caller aborted the run. Every catch of a failed request or
   * lookup calls it first: a check cut short is no finding about the feed.
   */
  throwIfAborted(): void {
    this.opts.signal?.throwIfAborted();
  }

  /** The methodology with the hash `sha256` that an item of the feed cites, once read. */
  citedMethodology(feedId: string, sha256: string): (MethodologyRead & { ok: true }) | undefined {
    return this.citedMethodologies.get(`${feedId} ${sha256}`);
  }

  setCitedMethodology(feedId: string, read: MethodologyRead & { ok: true }): void {
    this.citedMethodologies.set(`${feedId} ${read.sha256}`, read);
  }

  /** One GET through the client. Throws when it got no answer, or the run was aborted. */
  async get(url: string, headers?: Readonly<Record<string, string>>): Promise<HttpResponse> {
    const { signal } = this.opts;
    this.throwIfAborted();
    try {
      const res = await this.http.get(url, headers, signal ? { signal } : {});
      if (isRetryStatus(res.status)) this.reachable = false;
      return res;
    } catch (e) {
      this.throwIfAborted();
      if (!(e instanceof BodyTooLargeError || isInvalidUrlError(e))) this.reachable = false;
      throw e;
    }
  }

  /**
   * GET and strict-parse a JSON document. Reports and returns null on any
   * failure; a 404 is left to `onNotFound` to report, when given.
   */
  async getJson(
    check: CheckId,
    url: string,
    opts: { etag?: CheckId; numbers?: "allow"; onNotFound?: () => void } = {},
  ): Promise<{ value: JsonValue; text: string; res: HttpResponse } | null> {
    let res: HttpResponse;
    try {
      res = await this.get(url);
    } catch (e) {
      this.throwIfAborted();
      this.r.fail(check, url, `request failed: ${requestErrorText(e)}`);
      return null;
    }
    if (res.status === 404 && opts.onNotFound) {
      opts.onNotFound();
      return null;
    }
    if (res.status !== 200) {
      this.r.fail(check, url, `HTTP ${res.status}, expected 200`);
      return null;
    }
    const type = res.header("content-type") ?? "";
    if (!/^application\/([a-z0-9.+-]+\+)?json\b/i.test(type)) {
      this.r.warn(check, url, `content-type is '${type}', expected application/json`);
    }
    let value: JsonValue;
    try {
      value = parseCountedJson(
        res.body,
        opts.numbers ? { numbers: opts.numbers } : {},
        maxValuesOf(res.body.length),
      ).value;
    } catch (e) {
      this.r.fail(
        check,
        url,
        opts.numbers
          ? `not a JSON document: ${errorText(e)}${htmlHint(res.body)}`
          : `not a CADF JSON document (strict parse: no duplicate members, no numbers): ${errorText(e)}${htmlHint(res.body)}`,
      );
      return null;
    }
    if (opts.etag) await this.checkEtag(opts.etag, url, res);
    return { value, text: res.body, res };
  }

  /**
   * Strong `ETag`, and a conditional request with it returns `304` and no
   * body. A `200` with another `ETag` is a document that changed in between
   * (a snapshot was published): it is asked again with that one, a few times,
   * so a server whose tag never settles still fails.
   */
  async checkEtag(check: CheckId, url: string, res: HttpResponse, tries = 3): Promise<void> {
    const etag = res.header("etag");
    if (!etag) {
      this.r.fail(check, url, "response has no ETag");
      return;
    }
    if (etag.startsWith("W/")) {
      this.r.fail(check, url, `ETag ${etag} is weak; the spec requires a strong ETag`);
      return;
    }
    if (!/^"[\x21\x23-\x7e]*"$/.test(etag))
      this.r.warn(check, url, `ETag ${etag} is not a quoted entity tag`);
    let again: HttpResponse;
    try {
      again = await this.get(url, { "if-none-match": etag });
    } catch (e) {
      this.throwIfAborted();
      this.r.fail(check, url, `conditional request failed: ${requestErrorText(e)}`);
      return;
    }
    const changed = again.status === 200 ? again.header("etag") : null;
    if (changed !== null && changed !== etag && tries > 1) {
      await this.checkEtag(check, url, again, tries - 1);
      return;
    }
    if (again.status !== 304) {
      this.r.fail(
        check,
        url,
        `If-None-Match with the current ETag returned HTTP ${again.status}, expected 304`,
      );
    } else if (again.body.length > 0) {
      this.r.fail(check, url, "304 response has a body");
    } else {
      this.r.pass(check, url, "strong ETag; 304 on If-None-Match");
    }
  }

  /** Reports `value`'s schema check as `check` on `subject`; returns the typed document, or null. */
  parsed<K extends ParsedKind>(
    check: CheckId,
    subject: string,
    kind: K,
    value: unknown,
  ): DocumentTypes[K] | null {
    const p = readDocument(kind, value);
    if (p.ok) {
      if (!this.unknownValuesIn(check, subject, kind, p.value))
        this.r.pass(check, subject, "schema valid");
      this.warnUnknown(check, subject, kind, value);
      return p.value;
    }
    for (const problem of p.problems) this.r.fail(check, subject, `schema: ${problem}`);
    return null;
  }

  /**
   * Reports the values in the entries of `document` that this version does not
   * know: what depends on such an entry fails, and the rest is checked. An
   * entry nothing depends on is only a warning in a later version's document.
   * Those of an archive's items are left to the check of the items.
   */
  private unknownValuesIn(
    check: CheckId,
    subject: string,
    kind: ParsedKind,
    document: DocumentTypes[ParsedKind],
  ): boolean {
    if (kind !== "discovery" && kind !== "methodology") return false;
    const problems = validateDocument(kind, document);
    const { spec_version } = document as DiscoveryDocument | Methodology;
    const later = isLaterSpecVersion(spec_version);
    for (const e of problems) {
      const text = `schema: ${schemaProblem(e)}`;
      if (later && !e.path.startsWith("$.feeds["))
        this.r.warn(check, subject, `${text}; written for spec_version ${spec_version}`);
      else this.r.fail(check, subject, text);
    }
    return problems.length > 0;
  }

  /**
   * Warns of members this version's schemas do not name, once for each kind of
   * document and member. An archive's items are left to the check of the items.
   */
  warnUnknown(check: CheckId, subject: string, kind: DocumentKind, value: unknown): void {
    const fresh = unknownMembers(kind, value)
      .filter((path) => kind !== "archive" || !path.includes(".items["))
      .map((path) => path.replace(/\[[0-9]+\]/g, "[]"))
      .filter((path) => !this.unknownSeen.has(`${kind} ${path}`));
    if (fresh.length === 0) return;
    for (const path of fresh) this.unknownSeen.add(`${kind} ${path}`);
    this.r.warn(
      check,
      subject,
      `${[...new Set(fresh)].join(", ")}: not in spec_version ${SPEC_VERSION}, and ignored; a later version's, or a mistake`,
    );
  }

  /**
   * Records an item `feedId` served at `source`. Another copy of a known id
   * must be the same item; each copy with other bytes is kept and checked
   * too. A copy must pass the served-item schema to be kept. One with no
   * `item_id` is named by its place, `<source>#items/<index>`, so two of them
   * are not taken for one id.
   */
  addItem(raw: unknown, feedId: string, source: string, index: number): void {
    const id = itemIdOf(raw) ?? `${source}#items/${index}`;
    const canonical = canonicalize(raw);
    const copies = this.items.get(itemKey(feedId, id)) ?? [];
    const same = copies.find((c) => c.canonical === canonical);
    if (same) {
      same.sources.push(source);
      return;
    }
    const first = copies[0];
    if (first)
      this.r.fail(
        "item.id",
        id,
        `two different items share this id (${first.sources[0]} and ${source})`,
      );
    const subject = first ? `${id} (the copy at ${source})` : id;
    const item = this.parsed("item.schema", subject, "servedItem", raw);
    if (!item) return;
    this.items.set(itemKey(feedId, id), [
      ...copies,
      { item, canonical, subject, sources: [source] },
    ]);
  }

  /** Every copy `feedId` served, in the order first served. */
  feedItems(feedId: string): SeenItem[] {
    return [...this.items.entries()]
      .filter(([key]) => key.startsWith(itemKey(feedId, "")))
      .flatMap(([, copies]) => copies);
  }
}

function itemKey(feedId: string, itemId: string): string {
  return `${feedId}\u0000${itemId}`;
}

function declarationKey(feedId: string, contractId: string): string {
  return `${feedId}\u0000${contractId}`;
}
