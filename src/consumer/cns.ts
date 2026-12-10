/**
 * Discovery from a CNS name (SPEC.md 9.1, 16). A publisher writes its
 * discovery URL to the `url` of its CNS entry; the entry's owner is a party
 * the Canton network vouches for, so a consumer that starts from the name and
 * checks that the discovery document names that party has bound the host to
 * the party. Scan is a public API of an SV: pass the one you trust.
 */
import {
  type CnsEntry,
  cnsBindingProblems,
  cnsLookupUrl,
  parseCnsEntry,
  scanUrlProblem,
} from "../internal/cns.js";
import { type Discovery, discover } from "./discovery.js";
import { ConsumerError, type FetchOptions, getJson } from "./http.js";

export type { CnsEntry };

export interface CnsOptions extends FetchOptions {
  /** The current time, for the entry's expiry. Default: now. */
  now?: Date;
}

/**
 * The Scan answer for a CNS name; throws `ConsumerError` when there is no
 * usable entry, or before any request when `scanUrl` is not https (plain
 * http is allowed for a loopback host only).
 */
export async function lookupCnsEntry(
  name: string,
  scanUrl: string,
  options?: CnsOptions,
): Promise<CnsEntry> {
  const insecure = scanUrlProblem(scanUrl);
  if (insecure) throw new ConsumerError(`CNS ${name}: ${insecure}`, scanUrl);
  const url = cnsLookupUrl(name, scanUrl);
  const got = await getJson(url, options, {}, "allow");
  if (!got) throw new ConsumerError(`${url} answered 304 to an unconditional request`, url, 304);
  const parsed = parseCnsEntry(got.value, name, options?.now ?? new Date());
  if ("problem" in parsed) throw new ConsumerError(`CNS ${name}: ${parsed.problem}`, url, 200);
  return parsed.entry;
}

/**
 * Resolves `name` through Scan, runs `discover` on the entry's `url` and
 * throws unless the discovery document's publisher is the entry's owner.
 * To follow the feed, pass the result's `url` to `followFeed` with
 * `{ cns: found.cns }`: each sync then reads discovery again and refuses it
 * unless it is still bound to the entry.
 */
export async function discoverByCns(
  name: string,
  scanUrl: string,
  options?: CnsOptions,
): Promise<Discovery & { readonly cns: CnsEntry }> {
  const cns = await lookupCnsEntry(name, scanUrl, options);
  const discovery = await discover(cns.url, options);
  const problems = cnsBindingProblems(cns, discovery.document);
  if (problems.length > 0)
    throw new ConsumerError(`CNS ${name}: ${problems.join("; ")}`, discovery.url);
  return { ...discovery, cns };
}
