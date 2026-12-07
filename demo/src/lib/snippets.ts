/**
 * The code the Code tab shows, filled in with the feed the reader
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

/**
 * A browser snippet: the Node script's steps through `syncFeed`, with the
 * cursor and the store in `localStorage`. `syncFeed` also checks again every
 * held copy that is not verified yet, so an item whose archive or methodology
 * fetch failed once is verified on a later run, after the cursor has moved on.
 */
export function browserSnippet(baseUrl: string, feedId: string | null): string {
  return `import { discover, ItemStore, selectFeed, syncFeed } from "@fairmint/cadf/consumer";

const BASE_URL = ${literal(baseUrl)};
const FEED_ID = ${feedId === null ? "undefined" : literal(feedId)};

// Discovery first: the feed's URLs come from it. The publisher must allow
// cross-origin reads (CORS) for a browser to fetch them.
const discovery = await discover(BASE_URL);
const feed = selectFeed(discovery, FEED_ID);
const key = \`cadf:\${BASE_URL} \${feed.feed_id}\`;
const saved = JSON.parse(localStorage.getItem(key) ?? "null");
const store = saved ? ItemStore.fromJSON(saved.store) : new ItemStore();

// Poll from the stored cursor ("start" the first time); verify each item (schema, id,
// Ed25519 signature, Merkle inclusion, methodology hash); bind it to its archived
// snapshot; store it (replays skipped, conflicts flagged, signed corrections applied).
// Held copies that failed earlier, say on a network error, are checked again too.
const result = await syncFeed({ discovery, feed, store, state: saved?.poll ?? null });
localStorage.setItem(key, JSON.stringify({ poll: result.state, store: store.toJSON() }));

for (const id of result.newlyConflicted) console.warn(\`conflict: \${id}\`);
// Page supersessions are not signed and retire nothing on their own; only a
// verified correction's signed \`replaces\` does. Warn about every one held that it
// does not back, from this poll or an earlier one (result.unconfirmedSupersessions
// covers only the pages this poll read).
for (const s of store.unconfirmedSupersessions())
  console.warn(\`unconfirmed supersession: \${s.item_id} -> \${s.replaced_by}\`);
const pending = store.unverified().length;
if (pending > 0) console.warn(\`\${pending} held copies not verified yet (checked again next run)\`);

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

# Or as any party on Canton, through explicit disclosure (not released yet): needs a
# token that acts as your party, and the archive to serve each declaration's template id
CADF_LEDGER_JSON_API_URL=https://ledger.example.com \\
CADF_LEDGER_TOKEN="$LEDGER_TOKEN" \\
CADF_LEDGER_ACT_AS="$YOUR_PARTY_ID" \\
npx @fairmint/cadf validate ${baseUrl}${feed} --since start --ledger --disclosure

# As JSON, to keep the report
npx @fairmint/cadf validate ${baseUrl}${feed} --since start --json > cadf-report.json`;
}
