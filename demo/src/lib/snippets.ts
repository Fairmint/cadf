/**
 * The code the Code tab shows, filled in with the feed the reader picked.
 * The JavaScript snippets are the files in `examples/`, which the tests run
 * as they are; only their `BASE_URL` and `FEED_ID` values change here.
 */
import browserSource from "../../examples/browser.mjs?raw";
import consumerSource from "../../examples/cadf-consumer.mjs?raw";
import cantonLedgerSource from "../../examples/canton-ledger.mjs?raw";
import flowsSource from "../../examples/flows.mjs?raw";
import quickstartSource from "../../examples/quickstart.mjs?raw";

/** The values the example files carry: the specification's example publisher. */
export const EXAMPLE_BASE_URL = "https://feed.example.com";
export const EXAMPLE_FEED_ID = "example-equity";

const BASE_LINE = /^(const BASE_URL = .*)"https:\/\/feed\.example\.com";$/m;
const FEED_LINE = /^(const FEED_ID = .*)"example-equity";$/m;

/**
 * `source` with `baseUrl` and `feedId` in its `BASE_URL` and `FEED_ID`
 * lines. With no feed id the publisher's only feed is followed.
 */
export function fill(source: string, baseUrl: string, feedId: string | null): string {
  if (!BASE_LINE.test(source) || !FEED_LINE.test(source))
    throw new Error("an example no longer has its BASE_URL or FEED_ID line");
  // Callbacks, so `$&`, `$'` and the like in a value are inserted literally.
  return source
    .replace(BASE_LINE, (_, head: string) => `${head}${JSON.stringify(baseUrl)};`)
    .replace(
      FEED_LINE,
      (_, head: string) => `${head}${feedId === null ? "undefined" : JSON.stringify(feedId)};`,
    );
}

export const quickstart = (baseUrl: string, feedId: string | null) =>
  fill(quickstartSource, baseUrl, feedId);

export const flows = (baseUrl: string, feedId: string | null) => fill(flowsSource, baseUrl, feedId);

export const dailyJob = (baseUrl: string, feedId: string | null) =>
  fill(consumerSource, baseUrl, feedId);

export const browserSnippet = (baseUrl: string, feedId: string | null) =>
  fill(browserSource, baseUrl, feedId);

export const cantonLedger = (baseUrl: string, feedId: string | null) =>
  fill(cantonLedgerSource, baseUrl, feedId);

/** `value` as one POSIX shell word: single quotes, embedded `'` as `'\\''`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The plain HTTP calls, for a consumer in any language (curl and jq here). */
export function httpRecipe(baseUrl: string, feedId: string | null): string {
  const pick =
    feedId === null
      ? "jq -r '.feeds[0].feed_url'"
      : `jq -r --arg id ${shellQuote(feedId)} '.feeds[] | select(.feed_id == $id) | .feed_url'`;
  const feed = feedId === null ? "" : ` --feed ${shellQuote(feedId)}`;
  return `BASE_URL=${shellQuote(baseUrl)}

# 1. Discovery: the feeds, their URLs and the signing keys. Take every other URL from it.
curl -s "$BASE_URL/.well-known/canton-asset-feed.json" > discovery.json
FEED_URL=$(${pick} discovery.json)

# 2. The items since your cursor: "start" the first time, then the "next" you saved.
#    Follow "next" while "has_more" is true. Send If-None-Match with the page's ETag
#    next time, and an idle poll is one 304 Not Modified.
curl -s "$FEED_URL?since=start" | jq '{ next, has_more, items: [.items[] | { item_id, metric, value, unit, as_of }] }'

# 3. Verify every item before you use it: its Ed25519 signature under a discovery key,
#    its inclusion in the anchored Merkle root, its methodology hash and its archived
#    snapshot. The steps are in spec/VERIFY.md; the cadf CLI runs every one of them:
npx @fairmint/cadf validate "$BASE_URL"${feed} --since start`;
}

/** The CLI commands for the picked feed. */
export function cliCommands(rawBaseUrl: string, feedId: string | null): string {
  const baseUrl = shellQuote(rawBaseUrl);
  const feed = feedId === null ? "" : ` --feed ${shellQuote(feedId)}`;
  return `# Every check, from the first item ever published (exit code 0 when all pass)
npx @fairmint/cadf validate ${baseUrl}${feed} --since start

# Run on a schedule with a state file: it records each log head seen, and a later log
# that does not extend them fails (the publisher rebuilt its history)
npx @fairmint/cadf validate ${baseUrl}${feed} --state cadf-heads.json

# Also check the feed on Canton: its head, whose log commits to every snapshot (or each
# declaration, in a feed without a log). Needs a Ledger JSON API token that acts as
# the publisher or an observer party of the declarations
CADF_LEDGER_JSON_API_URL=https://ledger.example.com \\
CADF_LEDGER_TOKEN="$LEDGER_TOKEN" \\
CADF_LEDGER_READ_AS="$YOUR_PARTY_ID" \\
npx @fairmint/cadf validate ${baseUrl}${feed} --since start --ledger

# Or as any party on Canton, through explicit disclosure: needs a
# token that acts as your party, and the feed to serve the head's blob and template id
CADF_LEDGER_JSON_API_URL=https://ledger.example.com \\
CADF_LEDGER_TOKEN="$LEDGER_TOKEN" \\
CADF_LEDGER_ACT_AS="$YOUR_PARTY_ID" \\
npx @fairmint/cadf validate ${baseUrl}${feed} --since start --ledger --disclosure

# As JSON, to keep the report
npx @fairmint/cadf validate ${baseUrl}${feed} --since start --json > cadf-report.json`;
}
