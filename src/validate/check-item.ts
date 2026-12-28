/** VERIFY.md "Check an item", every step, for one copy of an item a feed served. */
import type { DiscoveryFeed } from "../core/types.js";
import { loadMethodology } from "./check-discovery.js";
import { itemDeclarationErrors } from "./checks.js";
import { itemLogErrors } from "./log.js";
import {
  type CitedMethodology,
  findMethodology,
  type MethodologyRead,
  methodologyProblems,
  ownChecksPassed,
  ownItemChecks,
} from "./own-checks.js";
import type { MethodologyEntry, SeenItem, Session } from "./session.js";

/** Checks every copy `feed` served that was not checked yet. */
export async function checkItems(s: Session, feed: DiscoveryFeed): Promise<void> {
  for (const seen of s.feedItems(feed.feed_id)) {
    if (s.checkedItems.has(seen)) continue;
    s.checkedItems.add(seen);
    await checkItem(s, seen, feed);
  }
}

export async function checkItem(s: Session, seen: SeenItem, feed: DiscoveryFeed): Promise<void> {
  const item = seen.item;
  const id = seen.subject;
  const anchor = item.evidence.anchor;
  if (!anchor || !item.signature) return; // the served schema requires both
  const asOf = item.as_of;

  const own = await ownItemChecks(item, {
    feedId: feed.feed_id,
    keys: s.publishedKeys,
    profiles: s.profiles,
    methodology: (cited) => readMethodology(s, cited, feed),
  });
  s.r.expect("item.id", id, own.id);
  if (own.correction) s.r.expect("correction", id, own.correction);
  s.r.expect("item.signature", id, own.signature);
  s.r.expect("item.anchor", id, own.anchor);

  // Its binding to the snapshot its anchor names and to the log, apart from its own checks.
  const decl = s.declaration(feed.feed_id, anchor.contract_id);
  const binding = decl
    ? {
        declaration: itemDeclarationErrors(item, seen.canonical, decl.snapshot, decl.asOf),
        log: itemLogErrors(item, decl.snapshot, s.logs.get(feed.feed_id)),
      }
    : {
        declaration: [`declaration ${anchor.contract_id} is not in the archive for ${asOf}`],
        log: [],
      };
  s.r.expect("declaration", id, binding.declaration);
  if (decl) s.r.expect("item.log", id, binding.log);
  const bound = binding.declaration.length === 0 && binding.log.length === 0;

  s.r.expect("item.release", id, own.release);

  const m = own.methodology;
  if (!m) s.r.skip("item.methodology", id, "not read: the item's signature does not verify");
  // Unreadable is reported once, for its URL (`loadMethodology`).
  else if (m.unreadable !== null) s.r.skip("item.methodology", id, m.unreadable);
  // Another feed's methodology is reported for its URL too, and fails the item, as `verifyItem` does.
  else s.r.expect("item.methodology", id, methodologyProblems(m));

  if (own.period) s.r.expect("item.period", id, own.period);

  for (const w of own.profile.warnings) s.r.warn("item.profile", id, w);
  if (own.profile.known) s.r.expect("item.profile", id, own.profile.errors);

  if (!ownChecksPassed(own) || !bound) return;
  const accepted = s.acceptedKeys.get(feed.feed_id) ?? new Set();
  s.acceptedKeys.set(feed.feed_id, accepted.add(item.signature.key_id));
}

/** The methodology `cited`, each document read and reported once per run (`loadMethodology`). */
async function readMethodology(
  s: Session,
  cited: CitedMethodology,
  feed: DiscoveryFeed,
): Promise<MethodologyRead> {
  const read = async (url: string) => asRead(url, await loadMethodology(s, url, feed.feed_id));
  const found = s.citedMethodology(feed.feed_id, cited.methodology_sha256);
  if (found) return found;
  const m = await findMethodology(
    cited,
    feed.methodology_url,
    // A copy that is not there is no problem of the feed: the item's own URL is read then.
    async (url) =>
      s.methodologies.has(url) || (await isServed(s, url))
        ? read(url)
        : { ok: false, problem: `${url} is not served` },
    read,
  );
  if (m.ok && m.sha256 === cited.methodology_sha256) s.setCitedMethodology(feed.feed_id, m);
  return m;
}

async function isServed(s: Session, url: string): Promise<boolean> {
  try {
    return (await s.get(url)).status === 200;
  } catch {
    s.throwIfAborted();
    return false;
  }
}

function asRead(url: string, m: MethodologyEntry): MethodologyRead {
  return m.methodology && m.sha256
    ? { ok: true, methodology: m.methodology, sha256: m.sha256 }
    : { ok: false, problem: `methodology ${url} could not be read` };
}
