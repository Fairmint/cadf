// npm install @fairmint/cadf, then: node canton-ledger.mjs
// Checks the feed on Canton. In a feed with a history log, one declaration stays active, the head:
// its log commits to every snapshot, so the check confirms the head is on the ledger, active, and
// holds the log the feed serves. In a feed that keeps every declaration active, it checks each
// snapshot's declaration: on the ledger, active, and naming what the archive serves.
import { followFeed } from "@fairmint/cadf";
import {
  clientCredentialsToken,
  declarationMatchErrors,
  jsonApiDeclarationFetcher,
} from "@fairmint/cadf/validate";

const BASE_URL = "https://feed.example.com";
const FEED_ID = "example-equity";

// Replace these placeholders with your participant's Ledger JSON API and a party that can read the
// declarations: the publisher or one of discovery's observer_parties.
const LEDGER_API_URL = "https://YOUR-PARTICIPANT.example.com/api/json-api";
const READ_AS_PARTY = "YOUR-OBSERVER-PARTY::1220...";

// A token that can read as that party, from the variables `cadf validate --ledger` reads: a static
// CADF_LEDGER_TOKEN when it is set, otherwise OAuth client credentials.
const env = process.env;
const staticToken = env.CADF_LEDGER_TOKEN;
const token = staticToken
  ? async () => staticToken
  : clientCredentialsToken({
      tokenUrl: env.CADF_LEDGER_OAUTH_TOKEN_URL ?? "https://YOUR-IDP.example.com/oauth/token",
      clientId: env.CADF_LEDGER_OAUTH_CLIENT_ID ?? "YOUR-CLIENT-ID",
      clientSecret: env.CADF_LEDGER_OAUTH_CLIENT_SECRET ?? "YOUR-CLIENT-SECRET",
      ...(env.CADF_LEDGER_OAUTH_AUDIENCE ? { audience: env.CADF_LEDGER_OAUTH_AUDIENCE } : {}),
      ...(env.CADF_LEDGER_OAUTH_SCOPE ? { scope: env.CADF_LEDGER_OAUTH_SCOPE } : {}),
    });

const ledger = jsonApiDeclarationFetcher({ url: LEDGER_API_URL, token, readAs: [READ_AS_PARTY] });

// Verifies every item against what the publisher serves and, in a feed with a log, confirms its head
// on Canton. One sync reads at most 1,000 pages, so repeat until complete.
const feed = followFeed(BASE_URL, { feedId: FEED_ID, ledger });
// A later sync can check a date again: keep its latest result.
const archiveByDate = new Map();
const problemsOf = new Map(); // the latest problems reported for each copy
let unreadable = 0; // entries that are not an item at all, so the store never holds them
let logCheck = null; // the latest check of the feed's log and its head
for (let done = false; !done; ) {
  const result = await feed.sync();
  if (result.log) logCheck = result.log;
  for (const { problems, raw, added } of result.items) {
    if (added.outcome === "invalid") unreadable += 1;
    else problemsOf.set(JSON.stringify(raw), problems);
  }
  for (const a of result.archives) archiveByDate.set(a.date, a);
  done = result.complete;
}
const archives = [...archiveByDate.values()];
const discovery = feed.discovery?.document;
if (!discovery) throw new Error("discovery was not read");
const keepsLog = discovery.feeds.find((f) => f.feed_id === feed.feedId)?.history === "log";

// An item or archive that failed the feed's own checks is a failure too: report it, don't skip it.
let failed = unreadable;
if (unreadable > 0) console.error(`${unreadable} feed entries are not items`);
// Judge items by where the store ended up, not by each sync: a held copy can pass a later check.
for (const copy of [...feed.store.pending(), ...feed.store.rejected()]) {
  failed += 1;
  const problems = problemsOf.get(JSON.stringify(copy.raw)) ?? [];
  console.error(`item ${copy.itemId} (${copy.status}): ${problems.join("; ") || "not verified"}`);
}
for (const id of feed.store.conflicts()) {
  failed += 1;
  console.error(`item ${id}: the feed served two different verified copies`);
}
if (keepsLog) {
  const head = logCheck?.log?.head;
  const onLedger = logCheck?.ledger;
  if (logCheck?.ok && head && onLedger?.status === "confirmed") {
    console.log(`head ${head.contract_id}: on Canton, active, log of ${head.history.size} entries`);
  } else {
    failed += 1;
    const why = onLedger?.status === "uncheckable" ? [onLedger.reason] : (logCheck?.problems ?? []);
    console.error(`history log: ${why.join("; ") || "not read"}`);
  }
}
for (const { archive, ok, date, problems } of archives) {
  if (!archive || !ok) {
    failed += 1;
    console.error(
      `archive ${date}: ${problems.join("; ") || "a snapshot or item failed its checks"}`,
    );
    continue;
  }
  for (const snapshot of archive.snapshots) {
    const { contract_id, log_index } = snapshot.declaration;
    if (keepsLog) {
      // The archive check proved this snapshot is entry log_index of the head's log.
      console.log(`${archive.date} r${snapshot.revision}: entry ${log_index} of the head's log`);
      continue;
    }
    const found = await ledger.fetchDeclaration(contract_id, {
      publisher_party: discovery.publisher.party_id,
      declaration: snapshot.declaration,
    });
    const errors =
      found.status === "active"
        ? declarationMatchErrors(found, snapshot, discovery)
        : [
            found.status === "not_found"
              ? "no such declaration on the ledger"
              : `the declaration is ${found.status}`,
          ];
    if (errors.length === 0) {
      console.log(`${archive.date} r${snapshot.revision}: on Canton and matches`);
    } else {
      failed += 1;
      console.error(`${archive.date} r${snapshot.revision} (${contract_id}): ${errors.join("; ")}`);
    }
  }
}
process.exitCode = failed > 0 ? 1 : 0;
