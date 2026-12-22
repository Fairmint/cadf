/** VERIFY.md "Check an item", every step, for one copy of an item a feed served. */
import type { DiscoveryFeed } from "../core/types.js";
import { loadMethodology } from "./check-discovery.js";
import { itemDeclarationErrors } from "./checks.js";
import { itemLogErrors } from "./log.js";
import {
  type MethodologyRead,
  methodologyProblems,
  ownChecksPassed,
  ownItemChecks,
} from "./own-checks.js";
import type { SeenItem, Session } from "./session.js";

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
  const date = item.as_of.slice(0, 10);

  const own = await ownItemChecks(item, {
    feedId: feed.feed_id,
    keys: s.publishedKeys,
    profiles: s.profiles,
    methodology: (url) => readMethodology(s, url, feed.feed_id),
  });
  s.r.expect("item.id", id, own.id);
  if (own.correction) s.r.expect("correction", id, own.correction);
  s.r.expect("item.signature", id, own.signature);
  s.r.expect("item.anchor", id, own.anchor);

  // Its binding to the snapshot its anchor names and to the log, apart from its own checks.
  const decl = s.declaration(feed.feed_id, anchor.contract_id);
  const binding = decl
    ? {
        declaration: itemDeclarationErrors(item, seen.canonical, decl.snapshot, decl.date),
        log: itemLogErrors(item, decl.snapshot),
      }
    : {
        declaration: [`declaration ${anchor.contract_id} is not in the archive for ${date}`],
        log: [],
      };
  s.r.expect("declaration", id, binding.declaration);
  if (decl) s.r.expect("item.log", id, binding.log);
  const bound = binding.declaration.length === 0 && binding.log.length === 0;

  for (const w of own.release.warnings) s.r.warn("item.release", id, w);
  s.r.expect("item.release", id, own.release.errors);

  const m = own.methodology;
  if (!m) s.r.skip("item.methodology", id, "not read: the item's signature does not verify");
  // Unreadable is reported once, for its URL (`loadMethodology`).
  else if (m.unreadable !== null) s.r.skip("item.methodology", id, m.unreadable);
  // Another feed's methodology is reported for its URL too, and fails the item, as `verifyItem` does.
  else s.r.expect("item.methodology", id, methodologyProblems(m));

  if (own.period) s.r.expect("item.period", id, own.period);

  for (const w of own.profile.warnings) s.r.warn("item.profile", id, w);
  if (own.profile.known) s.r.expect("item.profile", id, own.profile.errors);

  // A binding failure withholds the head; an item failing its own checks does not.
  if (!ownChecksPassed(own)) return;
  if (!bound) {
    s.withholdHead(feed.feed_id, `${id} did not bind to its snapshot`);
    return;
  }
  const accepted = s.acceptedKeys.get(feed.feed_id) ?? new Set();
  s.acceptedKeys.set(feed.feed_id, accepted.add(item.signature.key_id));
}

/** The methodology at `url`, read and reported once per run (`loadMethodology`). */
async function readMethodology(s: Session, url: string, feedId: string): Promise<MethodologyRead> {
  const m = await loadMethodology(s, url, feedId);
  return m.methodology && m.sha256
    ? { ok: true, methodology: m.methodology, sha256: m.sha256 }
    : { ok: false, problem: `methodology ${url} could not be read` };
}
