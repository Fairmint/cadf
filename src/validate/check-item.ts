/** VERIFY.md "Check an item", every step, for one item the run has seen. */
import { verifyItemAnchor } from "../core/item.js";
import type { DiscoveryFeed } from "../core/types.js";
import { loadMethodology } from "./check-discovery.js";
import {
  correctionErrors,
  itemDeclarationErrors,
  itemIdErrors,
  itemSignatureErrors,
  methodologyDocumentErrors,
  methodologyErrors,
  methodologyHashErrors,
  releaseProblems,
} from "./checks.js";
import { itemLogErrors } from "./log.js";
import { checkItemProfile } from "./profiles.js";
import type { CheckId } from "./report.js";
import type { SeenItem, Session } from "./session.js";

export async function checkItem(s: Session, seen: SeenItem, feed: DiscoveryFeed): Promise<void> {
  const item = seen.item;
  const id = item.item_id;
  const anchor = item.evidence.anchor;
  if (!anchor || !item.signature) return; // the served schema requires both
  const date = item.as_of.slice(0, 10);
  // Whether this item failed a check of its own, from its own results: a
  // methodology failure is reported once per URL, so the report's failure
  // count cannot tell.
  let ownFailed = false;
  const own = (check: CheckId, errors: readonly string[]): void => {
    if (errors.length > 0) ownFailed = true;
    s.r.expect(check, id, errors);
  };

  own("item.id", itemIdErrors(item, feed.feed_id));
  const correction = correctionErrors(item);
  if (correction) own("correction", correction);

  const signature = itemSignatureErrors(item, s.publishedKeys);
  own("item.signature", signature);

  const inclusion = verifyItemAnchor(item);
  own("item.anchor", inclusion.ok ? [] : [`wrong root: ${inclusion.reason}`]);
  const decl = s.declaration(feed.feed_id, anchor.contract_id);
  // Its binding to the snapshot and the log, apart from its own checks.
  const binding = decl
    ? {
        declaration: itemDeclarationErrors(item, seen.canonical, decl.snapshot, decl.date),
        log: feed.history === "log" ? itemLogErrors(item, decl.snapshot) : [],
      }
    : {
        declaration: [`declaration ${anchor.contract_id} is not in the archive for ${date}`],
        log: [],
      };
  s.r.expect("declaration", id, binding.declaration);
  if (decl && feed.history === "log") s.r.expect("item.log", id, binding.log);
  const bound = binding.declaration.length === 0 && binding.log.length === 0;

  const release = releaseProblems(item);
  for (const w of release.warnings) s.r.warn("item.release", id, w);
  own("item.release", release.errors);

  // An unsigned item could otherwise make the validator request any URL.
  const m =
    signature.length === 0
      ? await loadMethodology(s, item.evidence.methodology, feed.feed_id)
      : null;
  if (!m) {
    s.r.skip("item.methodology", id, "not read: the item's signature does not verify");
  } else if (!m.methodology || !m.sha256) {
    // Reported once for its URL; still a failure of this item's own checks.
    ownFailed = true;
    s.r.skip("item.methodology", id, `methodology ${item.evidence.methodology} could not be read`);
  } else {
    const hash = methodologyHashErrors(item, m.sha256);
    if (methodologyDocumentErrors(m.methodology, feed.feed_id).length > 0) ownFailed = true;
    own("item.methodology", hash.length > 0 ? hash : methodologyErrors(item, m.methodology));
  }

  const p = checkItemProfile(item, s.profiles);
  for (const w of p.warnings) s.r.warn("item.profile", id, w);
  if (p.known) own("item.profile", p.errors);

  // A binding failure withholds the head; an item failing its own checks does not.
  if (!bound && !ownFailed) s.withholdHead(feed.feed_id, `${id} did not bind to its snapshot`);
}
