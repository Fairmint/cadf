// npm install @fairmint/cadf, then: node quickstart.mjs
import { followFeed } from "@fairmint/cadf";

const BASE_URL = "https://feed.example.com";
const FEED_ID = "example-equity";

// Reads discovery, then every item since the feed's start, and verifies each one.
const feed = followFeed(BASE_URL, { feedId: FEED_ID });
await feed.sync();
// The newest verified value of each metric; an item that failed a check is never here.
console.table(
  feed.latest().map((i) => ({ metric: i.metric, value: i.value, unit: i.unit, as_of: i.as_of })),
);
