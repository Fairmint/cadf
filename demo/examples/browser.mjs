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
const { newlyEffective } = await feed.sync();
localStorage.setItem(KEY, JSON.stringify(feed.toJSON()));

console.log(`${newlyEffective.length} newly verified items`);
console.table(
  feed.latest().map((i) => ({ metric: i.metric, value: i.value, unit: i.unit, as_of: i.as_of })),
);
