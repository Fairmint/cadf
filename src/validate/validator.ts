/**
 * `cadf validate <base-url>`: checks a served CADF feed end to end.
 *
 * 1. Discovery: schema, template, signing keys (each also at `/keys/<id>`).
 * 2. Feed pages: schema, `ETag` and `304`, paging with `since`, publication
 *    order, supersessions; the Atom feed lists the same items.
 * 3. Every item: schema, id grammar, signature against a published key,
 *    inclusion proof against its anchor's root, methodology hash and rule,
 *    release block, profile rules.
 * 4. Archive for every date seen: revisions, `supersedes` chain, each root
 *    rebuilt from its items and padding leaves.
 * 5. Optionally (`ledger`), each declaration is still active on Canton and
 *    names the same root, methodology hash and signing key.
 *
 * Every problem is reported; nothing stops at the first failure.
 */
import { fromBase64, sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize, type JsonValue, parseStrictJson } from "../core/canonical-json.js";
import { compareItemIds, fullModeEntry, hashedText, verifyItemAnchor } from "../core/item.js";
import { leafHash, merkleRoot } from "../core/merkle.js";
import {
  type ArchiveDocument,
  type ArchiveSnapshot,
  type CadfItem,
  type DiscoveryDocument,
  type DiscoveryFeed,
  type FeedDocument,
  type SigningKey,
  SPEC_VERSION,
} from "../core/types.js";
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
} from "./checks.js";
import { fetchHttpClient, type HttpClient, type HttpResponse } from "./http.js";
import type { DeclarationFetcher, DeclarationLookup } from "./ledger.js";
import {
  bundledProfiles,
  checkItemProfile,
  type ProfileDefinition,
  profileRef,
} from "./profiles.js";
import { type CheckId, Reporter, type ValidationReport } from "./report.js";
import {
  type DocumentKind,
  SCHEMA_BASE,
  SCHEMA_FILES,
  schemaRegistry,
  validateDocument,
} from "./schemas.js";
import {
  atomEntryIds,
  hasAtomFeedElement,
  isJsonDocumentUrl,
  trimTrailingSlashes,
  withoutTrailingSlash,
} from "./text-scan.js";

/** Released builds of the declaration template (SPEC.md, "Reference contract"). */
export const KNOWN_DECLARATION_PACKAGES: ReadonlyArray<{
  version: string;
  package_name: string;
  template: string;
  package_id: string;
}> = [
  {
    version: "0.1.0",
    package_name: "cadf-declaration",
    template: "Cadf.Declaration:CadfDeclaration",
    package_id: "16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d",
  },
  {
    version: "0.2.0",
    package_name: "cadf-declaration",
    template: "Cadf.Declaration:CadfDeclaration",
    package_id: "f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85",
  },
];

export const DISCOVERY_PATH = "/.well-known/canton-asset-feed.json";

export interface ValidateOptions {
  /** The feed's base URL, or the discovery document's URL. */
  baseUrl: string;
  http?: HttpClient;
  /** Enables the on-ledger check. */
  ledger?: DeclarationFetcher;
  /** Also walk the feed with `?since=` from this cursor (for example a stored one), to the end. */
  since?: string;
  /** Extra archive dates to check, beyond the dates of the items seen. */
  dates?: readonly string[];
  /** Only this feed of the discovery document. Default: every feed. */
  feedId?: string;
  /** Upper bound on pages walked per feed. Default 1000. */
  maxPages?: number;
  /** Extra profiles beyond the bundled ones. */
  profiles?: readonly ProfileDefinition[];
  /** Also list every passed check. */
  verbose?: boolean;
}

interface SeenItem {
  item: CadfItem;
  canonical: string;
  sources: string[];
}

interface DeclarationEntry {
  date: string;
  snapshot: ArchiveSnapshot;
}

interface MethodologyEntry {
  methodology: Methodology | null;
  sha256: string | null;
}

/** RFC 3339 instant to epoch milliseconds (NaN when malformed). */
const ms = (t: string) => Date.parse(t);

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function schemaMessages(kind: DocumentKind, value: unknown): string[] {
  return validateDocument(kind, value).map((e) => `schema: ${e.path || "/"} ${e.message}`);
}

function withQuery(url: string, key: string, value: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;
}

class Validation {
  readonly r: Reporter;
  readonly http: HttpClient;
  readonly profiles: Map<string, ProfileDefinition>;
  readonly items = new Map<string, SeenItem>();
  readonly declarations = new Map<string, DeclarationEntry>();
  readonly methodologies = new Map<string, MethodologyEntry>();
  readonly keys = new Map<string, { key: SigningKey; raw: Uint8Array | null }>();
  /** The discovery document's keys by id, as the item checks take them. */
  readonly publishedKeys = new Map<string, SigningKey>();
  readonly stats = { pages: 0, items: 0, snapshots: 0, declarations: 0, archive_dates: 0 };
  discovery: DiscoveryDocument | null = null;
  keysBase = "";

  constructor(readonly opts: ValidateOptions) {
    this.r = new Reporter(opts.verbose ?? false);
    this.http = opts.http ?? fetchHttpClient();
    this.profiles = bundledProfiles();
    for (const p of opts.profiles ?? []) this.profiles.set(profileRef(p), p);
  }

  /** GET and strict-parse a JSON document. Reports and returns null on any failure. */
  async getJson(
    check: CheckId,
    url: string,
    opts: { etag?: CheckId; notFoundOk?: boolean } = {},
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
      value = parseStrictJson(res.body);
    } catch (e) {
      this.r.fail(
        check,
        url,
        `not a CADF JSON document (strict parse: no duplicate members, no numbers): ${errorText(e)}`,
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

  /* ---------------------------------------------------------------- */
  /* Discovery and keys                                                */
  /* ---------------------------------------------------------------- */

  discoveryUrl(): string {
    const base = this.opts.baseUrl.trim();
    if (isJsonDocumentUrl(base)) {
      this.keysBase = base.endsWith(DISCOVERY_PATH)
        ? base.slice(0, -DISCOVERY_PATH.length)
        : withoutTrailingSlash(new URL(".", base).href);
      return base;
    }
    this.keysBase = trimTrailingSlashes(base);
    return `${this.keysBase}${DISCOVERY_PATH}`;
  }

  async checkDiscovery(): Promise<DiscoveryDocument | null> {
    const url = this.discoveryUrl();
    const got = await this.getJson("discovery", url);
    if (!got) return null;
    if (!this.r.expect("discovery", url, schemaMessages("discovery", got.value), "schema valid"))
      return null;
    const d = got.value as unknown as DiscoveryDocument;
    if (d.spec_version !== SPEC_VERSION) {
      this.r.warn(
        "discovery",
        url,
        `spec_version ${d.spec_version}; this validator implements ${SPEC_VERSION}`,
      );
    }
    const t = d.declaration_template;
    const known = KNOWN_DECLARATION_PACKAGES.filter(
      (p) => p.package_name === t.package_name && p.template === t.template,
    );
    if (known.length === 0) {
      this.r.fail(
        "discovery",
        url,
        `declaration template ${t.package_name} ${t.template} is not a released CadfDeclaration`,
      );
    } else if (t.package_id === null) {
      this.r.warn(
        "discovery",
        url,
        "declaration_template.package_id is null; the ledger check accepts any released package id",
      );
    } else if (!known.some((p) => p.package_id === t.package_id)) {
      this.r.warn(
        "discovery",
        url,
        `declaration package id ${t.package_id} is not a release this validator knows`,
      );
    } else {
      this.r.pass("discovery", url, "declaration template is a released build");
    }
    const feedIds = new Set<string>();
    for (const f of d.feeds) {
      if (feedIds.has(f.feed_id))
        this.r.fail("discovery", url, `feed ${f.feed_id} is listed twice`);
      feedIds.add(f.feed_id);
      for (const u of [f.feed_url, f.atom_url, f.methodology_url, f.archive_url_template]) {
        try {
          if (new URL(u.replace("{date}", "2000-01-01")).origin !== new URL(url).origin) {
            this.r.warn("discovery", f.feed_id, `${u} is not on the discovery document's origin`);
          }
        } catch {
          this.r.fail("discovery", f.feed_id, `${u} is not a URL`);
        }
      }
    }
    await this.checkKeys(d, url);
    this.discovery = d;
    return d;
  }

  async checkKeys(d: DiscoveryDocument, url: string): Promise<void> {
    for (const k of d.signing_keys) {
      if (this.keys.has(k.key_id)) {
        this.r.fail("keys", k.key_id, "key id listed twice in discovery");
        continue;
      }
      let raw: Uint8Array | null = null;
      try {
        raw = fromBase64(k.public_key);
        if (raw.length !== 32) {
          this.r.fail("keys", k.key_id, `public key is ${raw.length} bytes, expected 32`);
          raw = null;
        }
      } catch (e) {
        this.r.fail("keys", k.key_id, `public key: ${errorText(e)}`);
      }
      if (k.valid_until !== null && ms(k.valid_until) < ms(k.valid_from)) {
        this.r.fail("keys", k.key_id, "valid_until is before valid_from");
      }
      this.keys.set(k.key_id, { key: k, raw });
      this.publishedKeys.set(k.key_id, k);
      const keyUrl = `${this.keysBase}/keys/${encodeURIComponent(k.key_id)}`;
      const got = await this.getJson("keys", keyUrl);
      if (!got) continue;
      const errors = schemaRegistry()
        .validate(`${SCHEMA_BASE}${SCHEMA_FILES.common}#/$defs/signingKey`, got.value)
        .map((e) => `schema: ${e.path || "/"} ${e.message}`);
      if (errors.length === 0 && canonicalize(got.value) !== canonicalize(k)) {
        errors.push("differs from the key in the discovery document");
      }
      this.r.expect("keys", keyUrl, errors, "matches discovery");
    }
    if (!d.signing_keys.some((k) => k.status === "active")) {
      this.r.warn("keys", url, "no signing key is active");
    }
  }

  /* ---------------------------------------------------------------- */
  /* Methodology                                                       */
  /* ---------------------------------------------------------------- */

  async methodology(url: string, feedId: string): Promise<MethodologyEntry> {
    const cached = this.methodologies.get(url);
    if (cached) return cached;
    const entry: MethodologyEntry = { methodology: null, sha256: null };
    this.methodologies.set(url, entry);
    const got = await this.getJson("methodology", url);
    if (!got) return entry;
    const errors = schemaMessages("methodology", got.value);
    if (!this.r.expect("methodology", url, errors, "schema valid")) return entry;
    const m = got.value as unknown as Methodology;
    const canonical = canonicalize(m);
    entry.methodology = m;
    entry.sha256 = sha256Hex(utf8(canonical));
    if (got.text !== canonical) {
      this.r.warn(
        "methodology",
        url,
        "not served byte for byte as hashed (the body is not its canonical JSON)",
      );
    }
    if (m.feed_id !== feedId)
      this.r.fail("methodology", url, `feed_id ${m.feed_id} is not ${feedId}`);
    const series = new Set<string>();
    for (const metric of m.metrics) {
      const k = `${metric.key} ${canonicalize(metric.dimensions)}`;
      if (series.has(k))
        this.r.fail(
          "methodology",
          url,
          `metric ${metric.key} is listed twice with the same dimensions`,
        );
      series.add(k);
    }
    return entry;
  }

  /* ---------------------------------------------------------------- */
  /* Feed pages                                                        */
  /* ---------------------------------------------------------------- */

  checkPage(page: JsonValue, url: string, feed: DiscoveryFeed): FeedDocument | null {
    const d = this.discovery;
    if (!d) return null;
    if (!this.r.expect("feed.schema", url, schemaMessages("feed", page), "schema valid"))
      return null;
    const p = page as unknown as FeedDocument;
    const errors: string[] = [];
    if (p.feed_id !== feed.feed_id) errors.push(`feed_id ${p.feed_id} is not ${feed.feed_id}`);
    if (p.network !== d.network)
      errors.push(`network ${p.network} is not discovery's ${d.network}`);
    if (p.publisher.party_id !== d.publisher.party_id)
      errors.push("publisher party differs from discovery");
    const key = this.keys.get(p.publisher.signing_key_id);
    if (!key)
      errors.push(`publisher.signing_key_id ${p.publisher.signing_key_id} is not in discovery`);
    else if (key.key.status !== "active") {
      this.r.warn(
        "feed.schema",
        url,
        `publisher.signing_key_id ${p.publisher.signing_key_id} is retired`,
      );
    }
    if (p.spec_version !== d.spec_version)
      errors.push(`spec_version ${p.spec_version} differs from discovery`);
    for (const e of errors) this.r.fail("feed.schema", url, e);
    this.stats.pages++;
    return p;
  }

  /** Items in a page sequence must be in publication order: declarations contiguous, leaves ascending. */
  checkOrder(items: readonly JsonValue[], subject: string): string[] {
    const order: string[] = [];
    let current: string | null = null;
    let lastLeaf = -1;
    let ok = true;
    for (const raw of items) {
      const item = raw as unknown as CadfItem;
      const anchor = item.evidence?.anchor;
      if (!anchor) continue;
      if (anchor.contract_id !== current) {
        if (order.includes(anchor.contract_id)) {
          ok = false;
          this.r.fail(
            "feed.paging",
            subject,
            `items of declaration ${anchor.contract_id} are not contiguous (publication order)`,
          );
        }
        current = anchor.contract_id;
        order.push(current);
        lastLeaf = -1;
      }
      const leaf = Number(anchor.leaf_index);
      if (leaf <= lastLeaf) {
        ok = false;
        this.r.fail(
          "feed.paging",
          subject,
          `${item.item_id} is not in leaf order within its snapshot`,
        );
      }
      lastLeaf = leaf;
    }
    if (ok) this.r.pass("feed.paging", subject, "publication order");
    return order;
  }

  checkSupersessions(p: FeedDocument, url: string): void {
    const ids = new Set(p.items.map((i) => i.item_id));
    const listed = new Set(p.supersessions.map((s) => `${s.item_id}\u0000${s.replaced_by}`));
    let ok = true;
    for (const item of p.items) {
      if (item.replaces !== undefined && !listed.has(`${item.replaces}\u0000${item.item_id}`)) {
        ok = false;
        this.r.fail(
          "correction",
          url,
          `${item.item_id} replaces ${item.replaces} but the page's supersessions do not list it`,
        );
      }
    }
    for (const s of p.supersessions) {
      if (!ids.has(s.item_id) && !ids.has(s.replaced_by)) {
        this.r.warn(
          "correction",
          url,
          `supersession ${s.item_id} -> ${s.replaced_by} names no item of the page`,
        );
      }
      const by = p.items.find((i) => i.item_id === s.replaced_by);
      if (by && by.replaces !== s.item_id) {
        ok = false;
        this.r.fail(
          "correction",
          url,
          `supersession says ${s.replaced_by} replaces ${s.item_id}, the item says ${by.replaces ?? "nothing"}`,
        );
      }
    }
    if (ok) this.r.pass("correction", url, "supersessions");
  }

  addItem(raw: JsonValue, source: string): void {
    const id =
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      typeof raw.item_id === "string"
        ? raw.item_id
        : `${source}#?`;
    const canonical = canonicalize(raw);
    const seen = this.items.get(id);
    if (seen) {
      if (seen.canonical !== canonical) {
        this.r.fail(
          "item.id",
          id,
          `two different items share this id (${seen.sources[0]} and ${source})`,
        );
      }
      seen.sources.push(source);
      return;
    }
    const errors = schemaMessages("servedItem", raw);
    if (!this.r.expect("item.schema", id, errors)) return;
    this.items.set(id, { item: raw as unknown as CadfItem, canonical, sources: [source] });
  }

  async walkFeed(
    feed: DiscoveryFeed,
  ): Promise<{ newest: FeedDocument | null; walkOrder: string[] }> {
    const url = feed.feed_url;
    const got = await this.getJson("feed.schema", url, { etag: "feed.etag" });
    let newest: FeedDocument | null = null;
    const walkOrder: string[] = [];
    if (got) {
      newest = this.checkPage(got.value, url, feed);
      if (newest) {
        this.checkSupersessions(newest, url);
        this.checkOrder(newest.items as unknown as JsonValue[], url);
        for (const i of newest.items) this.addItem(i as unknown as JsonValue, url);
        if (newest.items.length === 0)
          this.r.warn("feed.paging", url, "the newest page has no items");
      }
    }
    const starts: string[] = [];
    if (this.opts.since !== undefined) starts.push(this.opts.since);
    if (newest) starts.push(newest.next);
    const maxPages = this.opts.maxPages ?? 1000;
    for (const [n, start] of starts.entries()) {
      const walked: JsonValue[] = [];
      const pageIds = new Set<string>();
      let cursor = start;
      let pages = 0;
      let firstEtag = true;
      // The page that said has_more false, if any: polling its next must return nothing new.
      let promisedEnd: string | null = null;
      while (true) {
        if (pages >= maxPages) {
          this.r.warn("feed.paging", url, `stopped after ${maxPages} pages`);
          break;
        }
        pages++;
        const pageUrl = withQuery(url, "since", cursor);
        const res = await this.getJson(
          "feed.schema",
          pageUrl,
          firstEtag ? { etag: "feed.etag" } : {},
        );
        firstEtag = false;
        if (!res) break;
        const p = this.checkPage(res.value, pageUrl, feed);
        if (!p) break;
        if (promisedEnd !== null && p.items.length > 0) {
          this.r.fail(
            "feed.paging",
            pageUrl,
            `${promisedEnd} said has_more false, but polling its next returned ${p.items.length} item(s)`,
          );
        }
        this.checkSupersessions(p, pageUrl);
        for (const item of p.items) {
          if (pageIds.has(item.item_id)) {
            this.r.fail(
              "feed.paging",
              pageUrl,
              `${item.item_id} was already served on an earlier page of this walk`,
            );
          }
          pageIds.add(item.item_id);
          walked.push(item as unknown as JsonValue);
          this.addItem(item as unknown as JsonValue, pageUrl);
        }
        if (p.items.length === 0) {
          const errors: string[] = [];
          if (p.next !== cursor)
            errors.push(`an empty page must repeat the request's cursor, got next=${p.next}`);
          if (p.has_more) errors.push("an empty page says has_more");
          this.r.expect("feed.paging", pageUrl, errors, "end of feed");
          break;
        }
        if (p.next === cursor) {
          this.r.fail(
            "feed.paging",
            pageUrl,
            "a page with items returned the request's own cursor as next",
          );
          break;
        }
        // has_more false: the cursor must hold, so the next poll (checked above) returns nothing new.
        promisedEnd = p.has_more ? null : pageUrl;
        cursor = p.next;
      }
      if (n === 0 && this.opts.since !== undefined)
        walkOrder.push(...this.checkOrder(walked, `${url}?since=${start}`));
      // Items served after the newest page's `next` must not repeat the newest page.
      if (newest && start === newest.next) {
        const newestIds = new Set(newest.items.map((i) => i.item_id));
        for (const id of pageIds) {
          if (newestIds.has(id))
            this.r.fail("feed.paging", url, `${id} is served again after the newest page's cursor`);
        }
      }
    }
    return { newest, walkOrder };
  }

  async checkAtom(feed: DiscoveryFeed, newest: FeedDocument | null): Promise<void> {
    let res: HttpResponse;
    try {
      res = await this.http.get(feed.atom_url, { accept: "application/atom+xml" });
    } catch (e) {
      this.r.fail("feed.atom", feed.atom_url, `request failed: ${errorText(e)}`);
      return;
    }
    if (res.status !== 200) {
      this.r.fail("feed.atom", feed.atom_url, `HTTP ${res.status}, expected 200`);
      return;
    }
    if (!hasAtomFeedElement(res.body)) {
      this.r.fail("feed.atom", feed.atom_url, "not an Atom 1.0 feed");
      return;
    }
    const unescapeXml = (s: string) =>
      s
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&");
    const entryIds = atomEntryIds(res.body).map((id) => unescapeXml(id).trim());
    let ok = true;
    for (const id of entryIds) {
      if (!this.items.has(id)) {
        ok = false;
        this.r.warn("feed.atom", feed.atom_url, `entry ${id} is not an item of feed.json`);
      }
    }
    const atomIds = new Set(entryIds);
    for (const item of newest?.items ?? []) {
      if (!atomIds.has(item.item_id)) {
        ok = false;
        this.r.warn(
          "feed.atom",
          feed.atom_url,
          `newest item ${item.item_id} is not in the Atom feed`,
        );
      }
    }
    if (ok) this.r.pass("feed.atom", feed.atom_url, `${entryIds.length} entries match feed.json`);
  }

  /* ---------------------------------------------------------------- */
  /* Archive                                                           */
  /* ---------------------------------------------------------------- */

  async checkArchive(feed: DiscoveryFeed, date: string): Promise<void> {
    const url = feed.archive_url_template.replace("{date}", date);
    const got = await this.getJson("archive", url);
    if (!got) return;
    if (!this.r.expect("archive", url, schemaMessages("archive", got.value), "schema valid"))
      return;
    this.stats.archive_dates++;
    const a = got.value as unknown as ArchiveDocument;
    if (a.feed_id !== feed.feed_id)
      this.r.fail("archive", url, `feed_id ${a.feed_id} is not ${feed.feed_id}`);
    if (a.date !== date) this.r.fail("archive", url, `date ${a.date} is not the requested ${date}`);
    let previous: ArchiveSnapshot | null = null;
    for (const [i, s] of a.snapshots.entries()) {
      const subject = `${url} r${s.revision}`;
      const errors = snapshotChainErrors(date, s, i, previous);
      const other = this.declarations.get(s.declaration.contract_id);
      if (other) {
        if (other.date !== date || other.snapshot.revision !== s.revision) {
          errors.push(
            `declaration ${s.declaration.contract_id} is also listed for ${other.date} r${other.snapshot.revision}`,
          );
        }
      } else {
        this.stats.snapshots++;
      }
      this.declarations.set(s.declaration.contract_id, { date, snapshot: s });
      this.r.expect("archive", subject, errors, "revision chain");
      this.r.expect("declaration", subject, snapshotRootErrors(s), "root rebuilt from the archive");
      for (const item of s.items) this.addItem(item as unknown as JsonValue, subject);
      previous = s;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Items                                                             */
  /* ---------------------------------------------------------------- */

  async checkItem(seen: SeenItem, feed: DiscoveryFeed): Promise<void> {
    const item = seen.item;
    const id = item.item_id;
    const anchor = item.evidence.anchor;
    const signature = item.signature;
    if (!anchor || !signature) return; // the served schema requires both
    const date = item.as_of.slice(0, 10);

    // Id grammar and corrections.
    this.r.expect("item.id", id, itemIdErrors(item, feed.feed_id));
    const correction = correctionErrors(item);
    if (correction) this.r.expect("correction", id, correction);

    // Signature.
    const signatureErrors = itemSignatureErrors(item, this.publishedKeys);
    if (signatureErrors.length > 0)
      for (const e of signatureErrors) this.r.fail("item.signature", id, e);
    else this.r.pass("item.signature", id);

    // Inclusion proof, and the anchor against the declaration it names.
    const check = verifyItemAnchor(item);
    if (!check.ok) this.r.fail("item.anchor", id, `wrong root: ${check.reason}`);
    else this.r.pass("item.anchor", id);
    const decl = this.declarations.get(anchor.contract_id);
    if (!decl) {
      this.r.fail(
        "declaration",
        id,
        `declaration ${anchor.contract_id} is not in the archive for ${date}`,
      );
    } else {
      this.r.expect(
        "declaration",
        id,
        itemDeclarationErrors(item, seen.canonical, decl.snapshot, decl.date),
      );
    }

    // Release block.
    const release = releaseProblems(item);
    for (const w of release.warnings) this.r.warn("item.release", id, w);
    this.r.expect("item.release", id, release.errors);

    // Methodology.
    const m = await this.methodology(item.evidence.methodology, feed.feed_id);
    if (!m.methodology || !m.sha256) {
      this.r.skip(
        "item.methodology",
        id,
        `methodology ${item.evidence.methodology} could not be read`,
      );
    } else if (m.sha256 !== item.evidence.methodology_sha256) {
      this.r.fail(
        "item.methodology",
        id,
        `methodology hash does not resolve: ${item.evidence.methodology} hashes to ${m.sha256}, the item says ${item.evidence.methodology_sha256}`,
      );
    } else {
      this.r.expect("item.methodology", id, methodologyErrors(item, m.methodology));
    }

    // Profile.
    const p = checkItemProfile(item, this.profiles);
    for (const w of p.warnings) this.r.warn("item.profile", id, w);
    if (p.known) this.r.expect("item.profile", id, p.errors);
  }

  /* ---------------------------------------------------------------- */
  /* Ledger                                                            */
  /* ---------------------------------------------------------------- */

  async checkLedger(fetcher: DeclarationFetcher): Promise<void> {
    const d = this.discovery;
    if (!d) return;
    const known = KNOWN_DECLARATION_PACKAGES.filter(
      (p) =>
        p.package_name === d.declaration_template.package_name &&
        p.template === d.declaration_template.template,
    );
    for (const [cid, entry] of this.declarations) {
      const s = entry.snapshot;
      let lookup: DeclarationLookup;
      try {
        lookup = await fetcher.fetchDeclaration(cid, {
          publisher_party: d.publisher.party_id,
          declaration: s.declaration,
        });
      } catch (e) {
        this.r.fail("ledger", cid, `ledger lookup failed: ${errorText(e)}`);
        continue;
      }
      if (lookup.status === "not_found") {
        this.r.fail(
          "ledger",
          cid,
          "declaration not found on the ledger (or not visible to the reading party)",
        );
        continue;
      }
      if (lookup.status === "archived") {
        this.r.fail(
          "ledger",
          cid,
          `declaration for ${entry.date} r${s.revision} is archived; a publisher never archives a declaration`,
        );
        continue;
      }
      if (lookup.status === "rejected") {
        this.r.fail(
          "ledger",
          cid,
          `declaration for ${entry.date} r${s.revision}: ${lookup.reason}`,
        );
        continue;
      }
      if (lookup.status === "uncheckable") {
        this.r.skip(
          "ledger",
          cid,
          `declaration for ${entry.date} r${s.revision}: ${lookup.reason}`,
        );
        continue;
      }
      for (const w of lookup.warnings ?? []) this.r.warn("ledger", cid, w);
      const errors: string[] = [];
      if (lookup.template_id === null) {
        // A disclosure check runs a released package's choice, which says nothing of the
        // package that created the declaration: only a served template_id, sent with the
        // disclosed contract, has the ledger confirm that.
        const expectedPkg = d.declaration_template.package_id;
        errors.push(
          `the declaration's package is not confirmed (${expectedPkg !== null ? `discovery pins ${expectedPkg}` : "it must be a released cadf-declaration"}): the archive serves no template_id, so the disclosure check does not confirm which package created it; read the declaration as the publisher or an observer instead`,
        );
      } else {
        const [pkg, ...rest] = lookup.template_id.split(":");
        const template = rest.join(":");
        if (template !== d.declaration_template.template)
          errors.push(`template ${lookup.template_id} is not ${d.declaration_template.template}`);
        // The pin names the release the publisher creates under now. A publisher creates by package
        // name, so after an upgrade its earlier declarations keep the package that created them:
        // any release this validator knows passes too, as does the pin when the validator does
        // not know it yet.
        const expectedPkg = d.declaration_template.package_id;
        if (pkg !== expectedPkg && !known.some((p) => p.package_id === pkg)) {
          errors.push(
            `package id ${pkg} is not ${expectedPkg !== null ? `${expectedPkg} or another released cadf-declaration` : "a released cadf-declaration"}`,
          );
        }
        const servedTemplate = s.declaration.template_id;
        if (servedTemplate !== undefined && servedTemplate !== lookup.template_id)
          errors.push(`template_id ${servedTemplate} is not the ledger's ${lookup.template_id}`);
      }
      const x = lookup.declaration;
      if (x.publisher !== d.publisher.party_id)
        errors.push("publisher is not the discovery document's party");
      if (x.feedId !== entry.snapshot.items[0]?.feed_id) errors.push(`feedId ${x.feedId} differs`);
      if (ms(x.asOf) !== ms(s.as_of)) errors.push(`asOf ${x.asOf} is not ${s.as_of}`);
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
        const head = x.items.slice(0, expected.length);
        if (canonicalize(head) !== canonicalize(expected))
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
      this.r.expect("ledger", cid, errors, "active and matches the feed");
    }
  }

  /* ---------------------------------------------------------------- */
  /* Run                                                               */
  /* ---------------------------------------------------------------- */

  async run(): Promise<ValidationReport> {
    const d = await this.checkDiscovery();
    if (d) {
      const feeds = d.feeds.filter(
        (f) => this.opts.feedId === undefined || f.feed_id === this.opts.feedId,
      );
      if (feeds.length === 0)
        this.r.fail("discovery", this.opts.feedId ?? "", "no such feed in discovery");
      for (const feed of feeds) await this.runFeed(feed);
      if (this.opts.ledger) await this.checkLedger(this.opts.ledger);
      else this.r.skip("ledger", this.opts.baseUrl, "not requested (--ledger)");
    }
    this.stats.items = this.items.size;
    this.stats.declarations = this.declarations.size;
    return {
      target: this.opts.baseUrl,
      ok: !this.r.failed,
      findings: this.r.findings,
      counts: this.r.counts,
      stats: this.stats,
    };
  }

  async runFeed(feed: DiscoveryFeed): Promise<void> {
    const first = this.items.size;
    await this.methodology(feed.methodology_url, feed.feed_id);
    const { newest, walkOrder } = await this.walkFeed(feed);
    await this.checkAtom(feed, newest);
    const feedItems = [...this.items.values()].slice(first);
    const dates = new Set<string>(this.opts.dates ?? []);
    for (const s of feedItems) dates.add(s.item.as_of.slice(0, 10));
    for (const date of [...dates].sort()) await this.checkArchive(feed, date);

    // The newest page carries at least every item of the latest snapshot.
    const last = newest?.items[newest.items.length - 1]?.evidence.anchor?.contract_id;
    const latest = last ? this.declarations.get(last) : undefined;
    if (newest && latest) {
      const ids = new Set(newest.items.map((i) => i.item_id));
      const missing = latest.snapshot.items
        .filter((i) => !ids.has(i.item_id))
        .map((i) => i.item_id);
      this.r.expect(
        "feed.paging",
        feed.feed_url,
        missing.map((m) => `the newest page lacks ${m} of the latest snapshot`),
        "newest page holds the latest snapshot",
      );
    }
    // A correction is published after the snapshot it corrects.
    for (const [i, cid] of walkOrder.entries()) {
      const sup = this.declarations.get(cid)?.snapshot.declaration.supersedes;
      const j = sup ? walkOrder.indexOf(sup) : -1;
      if (j > i)
        this.r.fail("feed.paging", cid, "a correction is served before the snapshot it corrects");
    }
    for (const seen of [...this.items.values()].slice(first)) await this.checkItem(seen, feed);
  }
}

/** Validates the feed(s) served at `options.baseUrl`. */
export async function validateFeed(options: ValidateOptions): Promise<ValidationReport> {
  return new Validation(options).run();
}
