// npm install @fairmint/cadf, then: node quickstart.mjs
import { followFeed } from "@fairmint/cadf";

const BASE_URL = "https://feed.example.com";
const FEED_ID = "example-equity";

// Reads discovery, then every item since the feed's start, and verifies each one.
// One sync reads at most 1,000 pages, so a long feed takes a few: repeat until complete.
const feed = followFeed(BASE_URL, { feedId: FEED_ID });
while (!(await feed.sync()).complete);
// The newest verified value of each metric; an item that failed a check is never here.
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
