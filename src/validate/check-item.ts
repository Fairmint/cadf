/** VERIFY.md "Check an item", every step, for one item the run has seen. */
import { verifyItemAnchor } from "../core/item.js";
import type { DiscoveryFeed } from "../core/types.js";
import { loadMethodology } from "./check-discovery.js";
import {
  correctionErrors,
  itemDeclarationErrors,
  itemIdErrors,
  itemSignatureErrors,
  methodologyErrors,
  methodologyHashErrors,
  releaseProblems,
} from "./checks.js";
import { itemLogErrors } from "./log.js";
import { checkItemProfile } from "./profiles.js";
import type { SeenItem, Session } from "./session.js";

export async function checkItem(s: Session, seen: SeenItem, feed: DiscoveryFeed): Promise<void> {
  const item = seen.item;
  const id = item.item_id;
  const anchor = item.evidence.anchor;
  if (!anchor || !item.signature) return; // the served schema requires both
  const date = item.as_of.slice(0, 10);

  s.r.expect("item.id", id, itemIdErrors(item, feed.feed_id));
  const correction = correctionErrors(item);
  if (correction) s.r.expect("correction", id, correction);

  const signature = itemSignatureErrors(item, s.publishedKeys);
  s.r.expect("item.signature", id, signature);

  const inclusion = verifyItemAnchor(item);
  s.r.expect("item.anchor", id, inclusion.ok ? [] : [`wrong root: ${inclusion.reason}`]);
  const decl = s.declarations.get(anchor.contract_id);
  if (!decl) {
    s.r.fail(
      "declaration",
      id,
      `declaration ${anchor.contract_id} is not in the archive for ${date}`,
    );
  } else {
    s.r.expect(
      "declaration",
      id,
      itemDeclarationErrors(item, seen.canonical, decl.snapshot, decl.date),
    );
    if (feed.history === "log") s.r.expect("item.log", id, itemLogErrors(item, decl.snapshot));
  }

  const release = releaseProblems(item);
  for (const w of release.warnings) s.r.warn("item.release", id, w);
  s.r.expect("item.release", id, release.errors);

  // An unsigned item could otherwise make the validator request any URL.
  const m =
    signature.length === 0
      ? await loadMethodology(s, item.evidence.methodology, feed.feed_id)
      : null;
  if (!m) {
    s.r.skip("item.methodology", id, "not read: the item's signature does not verify");
  } else if (!m.methodology || !m.sha256) {
    s.r.skip("item.methodology", id, `methodology ${item.evidence.methodology} could not be read`);
  } else {
    const hash = methodologyHashErrors(item, m.sha256);
    s.r.expect(
      "item.methodology",
      id,
      hash.length > 0 ? hash : methodologyErrors(item, m.methodology),
    );
  }

  const p = checkItemProfile(item, s.profiles);
  for (const w of p.warnings) s.r.warn("item.profile", id, w);
  if (p.known) s.r.expect("item.profile", id, p.errors);
}
