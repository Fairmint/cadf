// With a bundler (Vite, esbuild, ...): npm install @fairmint/cadf
// The publisher must allow cross-origin reads (CORS) for a browser to fetch its feed.
import { followFeed } from "@fairmint/cadf";

const BASE_URL = "https://feed.example.com";
const FEED_ID = "example-equity";
const KEY = `cadf:${BASE_URL} ${FEED_ID}`;

// The state saved last time: the cursor and every item kept, so this run reads only what is new.
const feed = followFeed(BASE_URL, {
  feedId: FEED_ID,
  state: JSON.parse(localStorage.getItem(KEY) ?? "null"),
});
// A page has about 5 million characters of localStorage, an item takes about 1,700 (6,000 with
// ML-DSA-65 signatures). Without the save, the next load reads the feed again from the last one.
function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(feed.toJSON()));
  } catch (e) {
    console.error("the state was not saved; use IndexedDB for a feed this long", e);
  }
}

// One sync reads at most 1,000 pages: repeat until complete, saving after each.
let added = 0;
let result;
do {
  result = await feed.sync();
  save();
  added += result.newlyEffective.length;
} while (!result.complete);

console.log(`${added} newly verified items`);
// A flow's value is the amount over its period, which a held flow repeats: print the period.
console.table(
  feed.latest().map((i) => ({
    metric: i.metric,
    value: i.value,
    unit: i.unit,
    period: i.period_start && `${i.period_start}/${i.period_end}`,
    as_of: i.as_of,
  })),
);
// An item held back is not shown above: say why. The next load checks it again.
if (!result.ok) console.error(result.blocked);
