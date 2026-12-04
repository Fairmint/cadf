/**
 * The code the Integrate tab shows, filled in with the feed the reader
 * picked. The Node script is `examples/cadf-consumer.mjs`, checked in, type
 * checked and run by the tests; only its two defaults change here.
 */
import consumerScript from "../../examples/cadf-consumer.mjs?raw";
import { DEVNET_BASE_URL } from "./source";

const BASE_LINE = `const BASE_URL = process.env.CADF_BASE_URL || "${DEVNET_BASE_URL}";`;
const FEED_LINE = `const FEED_ID = process.env.CADF_FEED_ID || "";`;

/** A JavaScript string literal for `value`. */
function literal(value: string): string {
  return JSON.stringify(value);
}

/** The Node consumer script with `baseUrl` and `feedId` as its defaults. */
export function nodeConsumerScript(baseUrl: string, feedId: string | null): string {
  if (!consumerScript.includes(BASE_LINE) || !consumerScript.includes(FEED_LINE))
    throw new Error("examples/cadf-consumer.mjs no longer has its BASE_URL or FEED_ID line");
  // Callbacks, so `$&`, `$'` and the like in a value are inserted literally.
  return consumerScript
    .replace(BASE_LINE, () => `const BASE_URL = process.env.CADF_BASE_URL || ${literal(baseUrl)};`)
    .replace(
      FEED_LINE,
      () => `const FEED_ID = process.env.CADF_FEED_ID || ${literal(feedId ?? "")};`,
    );
}

/** A browser snippet: the same steps with the cursor in `localStorage`. */
export function browserSnippet(baseUrl: string, feedId: string | null): string {
  return `import {
  discover, ItemStore, MethodologyCache, pollFeed, selectFeed, verifyArchive, verifyItem,
} from "@fairmint/cadf/consumer";

const BASE_URL = ${literal(baseUrl)};
const FEED_ID = ${feedId === null ? "undefined" : literal(feedId)};

// Discovery first: the feed's URLs come from it. The publisher must allow
// cross-origin reads (CORS) for a browser to fetch them.
const discovery = await discover(BASE_URL);
const feed = selectFeed(discovery, FEED_ID);
const key = \`cadf:\${BASE_URL} \${feed.feed_id}\`;
const saved = JSON.parse(localStorage.getItem(key) ?? "null");
const store = saved ? ItemStore.fromJSON(saved.store) : new ItemStore();

// Poll from the stored cursor ("start" the first time), following next while has_more.
const poll = await pollFeed(feed, saved?.poll ?? null);

// Verify each item: schema, id, Ed25519 signature, Merkle inclusion, methodology hash.
const methodologies = new MethodologyCache();
const checked = await Promise.all(
  poll.items.map((raw) => verifyItem(raw, { discovery, feed, methodologies })),
);

// Rebuild each date's snapshot roots from the archive and bind the items to them.
const dates = [...new Set(checked.flatMap((v) => (v.item ? [v.item.as_of.slice(0, 10)] : [])))];
const unbound = new Set();
for (const date of dates) {
  const bind = poll.items.filter((raw) => String(raw.as_of).startsWith(date));
  // Every archived item is checked in full (signature, inclusion, methodology...).
  const archive = await verifyArchive(feed, date, { discovery, methodologies, bind });
  archive.bindings.forEach((b, i) => { if (!b.ok) unbound.add(bind[i]); });
}

// Store: replays skipped, conflicts flagged, signed corrections applied.
store.addSupersessions(poll.supersessions);
poll.items.forEach((raw, i) =>
  store.add(raw, { verified: checked[i].ok && !unbound.has(raw) }),
);
localStorage.setItem(key, JSON.stringify({ poll: poll.state, store: store.toJSON() }));

// Page supersessions are not signed and retire nothing on their own; only a
// verified correction's signed \`replaces\` does. Warn about any it does not back.
for (const s of store.unconfirmedSupersessions())
  console.warn(\`unconfirmed supersession: \${s.item_id} -> \${s.replaced_by}\`);

console.table(store.effective().map((s) => ({ id: s.item_id, value: s.raw.value, unit: s.raw.unit })));
`;
}

/** `value` as one POSIX shell word: single quotes, embedded `'` as `'\\''`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The CLI commands for the picked feed. */
export function cliCommands(rawBaseUrl: string, feedId: string | null): string {
  const baseUrl = shellQuote(rawBaseUrl);
  const feed = feedId === null ? "" : ` --feed ${shellQuote(feedId)}`;
  return `# Every check, from the first item ever published (exit code 0 when all pass)
npx @fairmint/cadf validate ${baseUrl}${feed} --since start

# Also check each declaration on Canton: needs a Ledger JSON API token that acts as
# the publisher or an observer party of the declarations
CADF_LEDGER_JSON_API_URL=https://ledger.example.com \\
CADF_LEDGER_TOKEN="$LEDGER_TOKEN" \\
CADF_LEDGER_READ_AS="$YOUR_PARTY_ID" \\
npx @fairmint/cadf validate ${baseUrl}${feed} --since start --ledger

# As JSON, to keep the report
npx @fairmint/cadf validate ${baseUrl}${feed} --since start --json > cadf-report.json`;
}
