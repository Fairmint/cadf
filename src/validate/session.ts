/**
 * The state one `validateFeed` run shares between its checks: the report,
 * the HTTP client, and what it has read so far (keys, methodologies, items
 * by id, declarations by feed and contract id, archives by feed and date).
 * Also the two HTTP checks every document fetch goes through.
 */
import { canonicalize, type JsonValue, parseStrictJson } from "../core/canonical-json.js";
import type { ArchiveSnapshot, CadfItem, DiscoveryDocument, SigningKey } from "../core/types.js";
import { errorText, itemIdOf } from "../internal/util.js";
import type { Methodology } from "../publisher/types.js";
import { fetchHttpClient, type HttpClient, type HttpResponse } from "./http.js";
import type { FeedLog, RecordedHead } from "./log.js";
import { bundledProfiles, type ProfileDefinition, profileRef } from "./profiles.js";
import { type AnchorStatus, type CheckId, Reporter, type SnapshotAnchor } from "./report.js";
import { type Parsed, parseDocument } from "./schemas.js";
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
  date: string;
  snapshot: ArchiveSnapshot;
  /** In a feed with a log: whether the snapshot's entry, history and proofs passed against the log. */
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
    Omit<SnapshotAnchor, "feed_id" | "date" | "revision" | "contract_id">
  >();
  /** The snapshots each archive read served, by feed id, then date. */
  readonly archives = new Map<string, Map<string, readonly ArchiveSnapshot[]>>();
  readonly methodologies = new Map<string, MethodologyEntry>();
  /** Each feed's log, by feed id, once its document verified. */
  readonly logs = new Map<string, FeedLog>();
  /** The recorded heads, plus each verified head this run saw. */
  heads: RecordedHead[];
  /** Per feed id, why this run must not record its head (VERIFY "Check the log" step 4). */
  readonly headWithheld = new Map<string, string[]>();
  /** Signing keys by id, with the raw public key when it is usable. */
  readonly keys = new Map<string, { key: SigningKey; raw: Uint8Array | null }>();
  /** The discovery document's keys by id, as the item checks take them. */
  readonly publishedKeys = new Map<string, SigningKey>();
  readonly stats = { pages: 0, items: 0, snapshots: 0, declarations: 0, archive_dates: 0 };
  discovery: DiscoveryDocument | null = null;
  /** The publisher base URL that `/keys/<id>` is under. */
  keysBase = "";
  /** `opts.baseUrl`, or the URL `opts.cns` resolved to. */
  baseUrl = "";

  constructor(readonly opts: ValidateOptions) {
    this.baseUrl = opts.baseUrl ?? "";
    this.r = new Reporter(opts.verbose ?? false);
    this.http = opts.http ?? fetchHttpClient();
    this.heads = [...(opts.recordedHeads ?? [])];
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
          date: e.date,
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
          a.date.localeCompare(b.date) ||
          Number(a.revision) - Number(b.revision),
      );
  }

  /** Keeps the feed's head from being recorded this run, for `reason`. */
  withholdHead(feedId: string, reason: string): void {
    const reasons = this.headWithheld.get(feedId);
    if (reasons) reasons.push(reason);
    else this.headWithheld.set(feedId, [reason]);
  }

  /** GET and strict-parse a JSON document. Reports and returns null on any failure. */
  async getJson(
    check: CheckId,
    url: string,
    opts: { etag?: CheckId; numbers?: "allow" } = {},
  ): Promise<{ value: JsonValue; text: string; res: HttpResponse } | null> {
    let res: HttpResponse;
    try {
      res = await this.http.get(url);
    } catch (e) {
      this.r.fail(check, url, `request failed: ${errorText(e)}`);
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
      value = parseStrictJson(res.body, opts.numbers ? { numbers: opts.numbers } : {});
    } catch (e) {
      this.r.fail(
        check,
        url,
        opts.numbers
          ? `not a JSON document: ${errorText(e)}`
          : `not a CADF JSON document (strict parse: no duplicate members, no numbers): ${errorText(e)}`,
      );
      return null;
    }
    if (opts.etag) await this.checkEtag(opts.etag, url, res);
    return { value, text: res.body, res };
  }

  /** Strong `ETag`, and a conditional request with it returns `304` and no body. */
  async checkEtag(check: CheckId, url: string, res: HttpResponse): Promise<void> {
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
      again = await this.http.get(url, { "if-none-match": etag });
    } catch (e) {
      this.r.fail(check, url, `conditional request failed: ${errorText(e)}`);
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

  /** Reports a document's schema check as `check` on `subject`; returns the typed document, or null. */
  parsed<T>(check: CheckId, subject: string, p: Parsed<T>): T | null {
    if (p.ok) {
      this.r.pass(check, subject, "schema valid");
      return p.value;
    }
    for (const problem of p.problems) this.r.fail(check, subject, `schema: ${problem}`);
    return null;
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
    const item = this.parsed("item.schema", subject, parseDocument("servedItem", raw));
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
