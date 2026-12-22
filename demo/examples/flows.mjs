// npm install @fairmint/cadf, then: node flows.mjs
import { flowPeriods, followFeed, seriesOf, sumFlow } from "@fairmint/cadf";

const BASE_URL = "https://feed.example.com";
const FEED_ID = "example-equity";

const feed = followFeed(BASE_URL, { feedId: FEED_ID });
let result = await feed.sync();
while (!result.complete) result = await feed.sync();
// A flow is an amount over its period. A hold repeats a period under a new item_id, so never
// add a flow by as_of: read each distinct period once, at its latest revision (SPEC 9.6).
for (const items of seriesOf(feed.items()).values()) {
  if (items[0].period_start === undefined) continue; // a point: a level, never added up
  const periods = flowPeriods(items); // oldest first
  for (const p of periods) console.log(p.item.metric, `${p.period_start}/${p.period_end}`, p.value);
  // The amount over whole periods, here all of them. sumFlow throws when the range splits a
  // period or covers time no verified period covers: a period not yet released, or one whose
  // only copy did not verify, which leaves a gap.
  const from = periods[0].period_start;
  const to = periods[periods.length - 1].period_end;
  let total;
  try {
    total = sumFlow(items, from, to);
  } catch (e) {
    total = `unavailable: ${e instanceof Error ? e.message : e}`;
  }
  console.log(items[0].metric, `${from}/${to}`, "total", total);
}
// A period whose items are held back is a gap here: say why.
if (!result.ok) {
  console.error(result.blocked);
  process.exitCode = 1;
}
