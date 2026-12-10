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
// One sync reads at most 1,000 pages: repeat until complete, saving after each.
let added = 0;
for (let done = false; !done; ) {
  const { complete, newlyEffective } = await feed.sync();
  localStorage.setItem(KEY, JSON.stringify(feed.toJSON()));
  added += newlyEffective.length;
  done = complete;
}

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
