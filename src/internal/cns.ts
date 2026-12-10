/**
 * The pure half of CNS discovery (SPEC.md 9.1): the Scan request that
 * resolves a CNS (ANS) name, the entry it answers with, and the check that
 * the discovery document it leads to is the entry owner's. The consumer
 * (`discoverByCns`) and `cadf validate --cns` fetch differently and share this.
 */
import type { JsonValue } from "../core/canonical-json.js";
import type { DiscoveryDocument } from "../core/types.js";
import { compareInstants } from "./time.js";

/** What the consumer uses of a Scan `AnsEntry`. */
export interface CnsEntry {
  name: string;
  /** The party that owns the entry (`user` in the Scan response). */
  party: string;
  /** The discovery URL the publisher wrote to the entry. */
  url: string;
  description: string;
  /** RFC 3339; absent for an entry that does not expire. */
  expiresAt?: string;
}

/**
 * Why `scanUrl` may not be asked: the entry's owner is what binds the host to
 * a party, so an answer over plain http could be forged on the way. Plain
 * http is allowed for a loopback host only (a local Scan in tests or dev).
 */
export function scanUrlProblem(scanUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(scanUrl.trim());
  } catch {
    return `Scan URL ${scanUrl} is not a URL`;
  }
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && isLoopback(url.hostname)) return null;
  return `Scan URL ${scanUrl} is not an https URL (plain http only for a loopback host)`;
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
  );
}

/** `GET <scanUrl>/v0/ans-entries/by-name/<name>`; a Scan root without `/api/scan` gets it added. */
export function cnsLookupUrl(name: string, scanUrl: string): string {
  const base = scanUrl.trim().replace(/\/+$/, "");
  const root = base.includes("/api/scan") ? base : `${base}/api/scan`;
  return `${root}/v0/ans-entries/by-name/${encodeURIComponent(name)}`;
}

/** Reads a Scan by-name response: `{ "entry": { name, user, url, description, expires_at? } }`. */
export function parseCnsEntry(
  value: JsonValue,
  name: string,
  now: Date,
): { entry: CnsEntry } | { problem: string } {
  const entry = isObject(value) ? value.entry : undefined;
  if (!isObject(entry)) return { problem: "the response has no entry" };
  const { name: got, user, url, description, expires_at: expires } = entry;
  if (typeof got !== "string" || typeof user !== "string" || typeof url !== "string")
    return { problem: "the entry lacks a string name, user or url" };
  if (got !== name) return { problem: `the answer is for ${got}, not ${name}` };
  if (typeof expires === "string") {
    // Strict RFC 3339 with an explicit offset, at full fractional precision: Date.parse would read a
    // zone-less value in the host's zone and roll an impossible date over to a real one.
    const order = compareInstants(expires, now.toISOString());
    if (order === null) return { problem: `expires_at ${expires} is not a timestamp` };
    if (order <= 0) return { problem: `the entry expired at ${expires}` };
  }
  try {
    if (new URL(url).protocol !== "https:") return { problem: `url ${url} is not an https URL` };
  } catch {
    return { problem: `url ${url} is not a URL` };
  }
  return {
    entry: {
      name: got,
      party: user,
      url,
      description: typeof description === "string" ? description : "",
      ...(typeof expires === "string" ? { expiresAt: expires } : {}),
    },
  };
}

/**
 * Why `document` is not the one `entry` leads to: the host speaks for the
 * party only when the publisher it names is the entry's owner (and, when it
 * names a CNS name, this one).
 */
export function cnsBindingProblems(
  entry: Pick<CnsEntry, "name" | "party">,
  document: DiscoveryDocument,
): string[] {
  const problems: string[] = [];
  const publisher = document.publisher;
  if (publisher.party_id !== entry.party)
    problems.push(
      `discovery names publisher ${publisher.party_id}, but ${entry.name} is owned by ${entry.party}`,
    );
  if (publisher.cns_name !== undefined && publisher.cns_name !== entry.name)
    problems.push(`discovery names CNS name ${publisher.cns_name}, not ${entry.name}`);
  return problems;
}

function isObject(v: unknown): v is { [k: string]: JsonValue } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
