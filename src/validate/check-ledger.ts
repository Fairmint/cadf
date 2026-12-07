/** Optional: each archived declaration is active on Canton and matches what the feed serves. */
import { errorText } from "../internal/util.js";
import {
  type DeclarationFetcher,
  type DeclarationLookup,
  declarationMatchErrors,
} from "./ledger.js";
import type { Session } from "./session.js";

export async function checkLedger(s: Session, fetcher: DeclarationFetcher): Promise<void> {
  const d = s.discovery;
  if (!d) return;
  for (const [cid, entry] of s.declarations) {
    const snapshot = entry.snapshot;
    const which = `declaration for ${entry.date} r${snapshot.revision}`;
    let lookup: DeclarationLookup;
    try {
      lookup = await fetcher.fetchDeclaration(cid, {
        publisher_party: d.publisher.party_id,
        declaration: snapshot.declaration,
      });
    } catch (e) {
      s.r.fail("ledger", cid, `ledger lookup failed: ${errorText(e)}`);
      continue;
    }
    switch (lookup.status) {
      case "not_found":
        s.r.fail(
          "ledger",
          cid,
          "declaration not found on the ledger (or not visible to the reading party)",
        );
        break;
      case "archived":
        s.r.fail("ledger", cid, `${which} is archived; a publisher never archives a declaration`);
        break;
      case "rejected":
        s.r.fail("ledger", cid, `${which}: ${lookup.reason}`);
        break;
      case "uncheckable":
        s.r.skip("ledger", cid, `${which}: ${lookup.reason}`);
        break;
      case "active":
        for (const w of lookup.warnings ?? []) s.r.warn("ledger", cid, w);
        s.r.expect(
          "ledger",
          cid,
          declarationMatchErrors(lookup, snapshot, d),
          "active and matches the feed",
        );
        break;
    }
  }
}
