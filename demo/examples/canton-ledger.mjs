// npm install @fairmint/cadf, then: node canton-ledger.mjs
// Checks each snapshot's declaration on Canton: is the contract on the ledger, still active, and
// does it name the same root, methodology hash and signing key as the archive the feed serves?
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

// Verifies every item against what the publisher serves; the ledger check below adds Canton.
const feed = followFeed(BASE_URL, { feedId: FEED_ID });
const { archives } = await feed.sync();
const discovery = feed.discovery?.document;
if (!discovery) throw new Error("discovery was not read");

let failed = 0;
for (const { archive, ok } of archives) {
  // An archive that failed its own checks is reported by sync(); its items are not in use.
  if (!archive || !ok) continue;
  for (const snapshot of archive.snapshots) {
    const { contract_id } = snapshot.declaration;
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
