/** The discovery document, its signing keys and the methodologies it names. */

import { archiveUrl, discoveryUrl } from "../consumer/discovery.js";
import { ALGORITHM_SIZES, isSignatureAlgorithm } from "../core/algorithms.js";
import { fromBase64, sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { type DiscoveryDocument, READS_VERSIONS, readsSpecVersion } from "../core/types.js";
import {
  type CnsEntry,
  cnsBindingProblems,
  cnsLookupUrl,
  parseCnsEntry,
  scanUrlProblem,
} from "../internal/cns.js";
import { DISCOVERY_PATH } from "../internal/protocol.js";
import { withMissingScheme } from "../internal/request.js";
import { compareUtcTimestamps } from "../internal/time.js";
import { errorText, isRecord } from "../internal/util.js";
import { methodologyDocumentErrors } from "./checks.js";
import { type ExpectedPublisher, expectedPublisherErrors } from "./expect.js";
import { changedKeyErrors } from "./keys.js";
import { KNOWN_DECLARATION_PACKAGES } from "./packages.js";
import {
  SCHEMA_BASE,
  SCHEMA_FILES,
  schemaProblem,
  schemaRegistry,
  unknownValues,
} from "./schemas.js";
import type { MethodologyEntry, Session } from "./session.js";
import { withoutTrailingSlash } from "./text-scan.js";

/** The base URL that `/keys/<id>` is under: the discovery URL without its path or file name. */
function keysBaseOf(discovery: string): string {
  return discovery.endsWith(DISCOVERY_PATH)
    ? discovery.slice(0, -DISCOVERY_PATH.length)
    : withoutTrailingSlash(new URL(".", discovery).href);
}

/** Reads the CNS entry through Scan and points the session at its `url`; null (and a failure) when there is none. */
export async function resolveCns(
  s: Session,
  cns: { name: string; scanUrl: string },
): Promise<CnsEntry | null> {
  const insecure = scanUrlProblem(cns.scanUrl);
  if (insecure) {
    s.r.fail("discovery", cns.scanUrl, `CNS ${cns.name}: ${insecure}`);
    return null;
  }
  const lookup = cnsLookupUrl(cns.name, cns.scanUrl);
  const got = await s.getJson("discovery", lookup, { numbers: "allow" });
  if (!got) return null;
  const parsed = parseCnsEntry(got.value, cns.name, new Date());
  if ("problem" in parsed) {
    s.r.fail("discovery", lookup, `CNS ${cns.name}: ${parsed.problem}`);
    return null;
  }
  s.baseUrl = parsed.entry.url;
  return parsed.entry;
}

/** The discovery document's publisher must be the CNS entry's owner (SPEC.md 16). */
export function checkCnsBinding(s: Session, entry: CnsEntry, d: DiscoveryDocument): void {
  const problems = cnsBindingProblems(entry, d);
  for (const p of problems) s.r.fail("discovery", `cns:${entry.name}`, p);
  // `discoverByCns` refuses this document, so no feed of it may record a head (`--state`).
  if (problems.length > 0)
    for (const f of d.feeds)
      s.withholdHead(f.feed_id, `discovery is not bound to CNS ${entry.name}`);
  if (problems.length === 0)
    s.r.pass("discovery", `cns:${entry.name}`, "discovery's publisher is the CNS entry's owner");
}

/** The discovery document must name the publisher and network the caller expects (`ValidateOptions.expect`). */
export function checkExpected(s: Session, expected: ExpectedPublisher, d: DiscoveryDocument): void {
  const errors = expectedPublisherErrors(expected, d);
  s.r.expect("discovery", s.baseUrl, errors, "discovery names the expected publisher");
  // Another publisher's feeds must not record heads into this one's state.
  if (errors.length > 0)
    for (const f of d.feeds)
      s.withholdHead(f.feed_id, "discovery does not name the expected publisher");
}

/**
 * Discovery must list the recorded keys (`ValidateOptions.recordedKeys`) of its
 * feeds unchanged: a host that lists its own key under one of these ids can
 * sign anything as the publisher. A key it no longer lists is no failure here.
 */
export function checkRecordedKeys(s: Session, d: DiscoveryDocument): void {
  const feeds = new Set(d.feeds.map((f) => f.feed_id));
  const recorded = s.recordedKeys.filter((k) => feeds.has(k.feed_id));
  if (recorded.length === 0) return;
  const errors = changedKeyErrors(s.publishedKeys, recorded);
  s.r.expect("keys", s.baseUrl, errors, `every recorded key is unchanged (${recorded.length})`);
  // The document is one: a consumer refuses all of it, so no feed of it may record a head.
  if (errors.length > 0)
    for (const f of d.feeds) s.withholdHead(f.feed_id, "discovery changes a recorded key");
}

export async function checkDiscovery(s: Session): Promise<DiscoveryDocument | null> {
  // A caller's own client may resolve anything; the platform's fetch cannot.
  const suggested = s.opts.http || s.opts.fetch ? null : withMissingScheme(s.baseUrl);
  if (suggested !== null) {
    s.r.fail("discovery", s.baseUrl, `the URL has no scheme: did you mean ${suggested}?`);
    return null;
  }
  const url = discoveryUrl(s.baseUrl);
  s.keysBase = keysBaseOf(url);
  const got = await s.getJson("discovery", url);
  if (!got) return null;
  const served = isRecord(got.value) ? got.value.spec_version : undefined;
  if (typeof served === "string" && !readsSpecVersion(served)) {
    s.r.fail("discovery", url, `spec_version ${served}; this validator reads ${READS_VERSIONS}`);
    return null;
  }
  const d = s.parsed("discovery", url, "discovery", got.value);
  if (!d) return null;
  const t = d.declaration_template;
  const known = KNOWN_DECLARATION_PACKAGES.filter(
    (p) => p.package_name === t.package_name && p.template === t.template,
  );
  if (known.length === 0) {
    s.r.fail(
      "discovery",
      url,
      `declaration template ${t.package_name} ${t.template} is not a released CadfDeclaration`,
    );
  } else if (t.package_id === null) {
    s.r.warn(
      "discovery",
      url,
      "declaration_template.package_id is null; the ledger check accepts any released package id",
    );
  } else if (!known.some((p) => p.package_id === t.package_id)) {
    s.r.warn(
      "discovery",
      url,
      `declaration package id ${t.package_id} is not a release this validator knows; the ledger check refuses it`,
    );
  } else {
    s.r.pass("discovery", url, "declaration template is a released build");
  }
  const feedIds = new Set<string>();
  for (const f of d.feeds) {
    if (feedIds.has(f.feed_id)) {
      // A consumer's `discover` refuses this document, so no feed of it may record a head.
      // Only the first listing is checked.
      s.r.fail("discovery", url, `feed ${f.feed_id} is listed twice`);
      for (const g of d.feeds) {
        s.withholdHead(g.feed_id, `feed ${f.feed_id} is listed twice in discovery`);
      }
      continue;
    }
    feedIds.add(f.feed_id);
    if (f.update_policy === undefined && f.max_interval === undefined)
      s.r.warn(
        "discovery",
        f.feed_id,
        "says neither when it publishes (update_policy) nor the longest silence to expect (max_interval)",
      );
    const urls = [f.feed_url, f.methodology_url, archiveUrl(f, "2000-01-01T00:00:00Z"), f.log_url];
    if (f.atom_url !== undefined) urls.push(f.atom_url);
    for (const u of urls) {
      try {
        if (new URL(u).origin !== new URL(url).origin) {
          s.r.warn("discovery", f.feed_id, `${u} is not on the discovery document's origin`);
        }
      } catch {
        s.r.fail("discovery", f.feed_id, `${u} is not a URL`);
      }
    }
  }
  await checkKeys(s, d, url);
  s.discovery = d;
  return d;
}

async function checkKeys(s: Session, d: DiscoveryDocument, url: string): Promise<void> {
  for (const k of d.signing_keys) {
    if (s.keys.has(k.key_id)) {
      s.r.fail("keys", k.key_id, "key id listed twice in discovery");
      // A consumer's `discover` refuses this document, so no feed of it may record a head.
      for (const f of d.feeds)
        s.withholdHead(f.feed_id, `key ${k.key_id} is listed twice in discovery`);
      continue;
    }
    let raw: Uint8Array | null = null;
    if (unknownValues("signingKey", k).length > 0) {
      s.keys.set(k.key_id, { key: k, raw });
      s.publishedKeys.set(k.key_id, k);
      continue;
    }
    try {
      raw = fromBase64(k.public_key);
      const size = isSignatureAlgorithm(k.alg) ? ALGORITHM_SIZES[k.alg].publicKey : null;
      if (raw.length !== size) {
        s.r.fail(
          "keys",
          k.key_id,
          size === null
            ? `unknown algorithm ${String(k.alg)}`
            : `public key is ${raw.length} bytes, expected ${size} for ${k.alg}`,
        );
        raw = null;
      }
    } catch (e) {
      s.r.fail("keys", k.key_id, `public key: ${errorText(e)}`);
    }
    if (k.valid_until !== null && compareUtcTimestamps(k.valid_until, k.valid_from) < 0) {
      s.r.fail("keys", k.key_id, "valid_until is before valid_from");
    }
    s.keys.set(k.key_id, { key: k, raw });
    s.publishedKeys.set(k.key_id, k);
    const keyUrl = `${s.keysBase}/keys/${encodeURIComponent(k.key_id)}`;
    const got = await s.getJson("keys", keyUrl);
    if (!got) continue;
    const errors = schemaRegistry()
      .validate(`${SCHEMA_BASE}${SCHEMA_FILES.common}#/$defs/signingKey`, got.value)
      .map((e) => `schema: ${schemaProblem(e)}`);
    if (errors.length === 0 && canonicalize(got.value) !== canonicalize(k)) {
      errors.push("differs from the key in the discovery document");
    }
    s.r.expect("keys", keyUrl, errors, "matches discovery");
  }
  if (!d.signing_keys.some((k) => k.status === "active")) {
    s.r.warn("keys", url, "no signing key is active");
  }
}

/**
 * The methodology at `url`, read and checked once per run: schema, served as
 * its canonical JSON (the bytes items hash), and `methodologyDocumentErrors`.
 * Its `feed_id` is checked once for every feed that cites the URL: feeds of
 * one publisher may share a URL, and only one of them is its feed.
 */
export async function loadMethodology(
  s: Session,
  url: string,
  feedId: string,
): Promise<MethodologyEntry> {
  const cached = s.methodologies.get(url);
  if (cached) {
    if (cached.methodology && !cached.feeds.has(feedId)) {
      cached.feeds.add(feedId);
      if (cached.methodology.feed_id !== feedId)
        s.r.fail(
          "methodology",
          url,
          `methodology feed_id ${cached.methodology.feed_id} is not ${feedId}`,
        );
    }
    return cached;
  }
  const entry: MethodologyEntry = { methodology: null, sha256: null, feeds: new Set([feedId]) };
  s.methodologies.set(url, entry);
  const got = await s.getJson("methodology", url);
  if (!got) return entry;
  const m = s.parsed("methodology", url, "methodology", got.value);
  if (!m) return entry;
  const canonical = canonicalize(m);
  entry.methodology = m;
  entry.sha256 = sha256Hex(utf8(canonical));
  if (got.text !== canonical) {
    s.r.warn(
      "methodology",
      url,
      "not served byte for byte as hashed (the body is not its canonical JSON)",
    );
  }
  for (const e of methodologyDocumentErrors(m, { feedId, profiles: s.profiles }))
    s.r.fail("methodology", url, e);
  return entry;
}
