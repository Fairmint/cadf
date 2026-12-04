#!/usr/bin/env node
// @ts-check
/**
 * A complete CADF consumer: pull, verify and store one feed. Run it once a
 * day (cron, a scheduled job); each run reads only what was published since
 * the last one.
 *
 *   npm install @fairmint/cadf
 *   node cadf-consumer.mjs
 *
 * Node.js 22 or later. Configuration (all optional):
 *   CADF_BASE_URL   the publisher's base URL (its discovery document is under it)
 *   CADF_FEED_ID    the feed to follow; may be empty when the publisher lists one feed
 *   CADF_DATA_DIR   where the cursor, the store and the output go (default ./cadf-data)
 *
 * What it writes, in CADF_DATA_DIR:
 *   state.json   per base URL and feed_id: the poll cursor (and ETag) and the item store
 *   items.jsonl  one line per item when it first verifies (new, or a held copy that failed
 *                earlier, say on a network error, and passed later), append-only, with
 *                item_id and replaces
 *
 * Exit code 0 when every held item is verified and no item_id is in conflict;
 * 1 when an item failed a check in this run, a held copy is still not verified
 * (each run checks those again), or an item_id was served with two different
 * contents (a conflict); 2 when the feed could not be read (the stored cursor
 * is then unchanged, so the next run retries safely).
 *
 * The store keeps every copy it received and never drops one. A copy that failed
 * on a network error passes on a later run; one that is invalid for good (a bad
 * signature, a value that does not match its archived snapshot, a tampered copy)
 * or an item_id in conflict never does, so every later run exits 1 too, naming
 * it, until the publisher's problem is resolved and this feed's entry is removed
 * from state.json (the next run then polls the feed from the start again).
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discover, ItemStore, selectFeed, syncFeed } from "@fairmint/cadf/consumer";

const BASE_URL = process.env.CADF_BASE_URL || "https://apiv2.dev.fairmint.co/cadf";
const FEED_ID = process.env.CADF_FEED_ID || "";
const DATA_DIR = process.env.CADF_DATA_DIR || "cadf-data";

const STATE_FILE = join(DATA_DIR, "state.json");
const ITEMS_FILE = join(DATA_DIR, "items.jsonl");

/**
 * @typedef {import("@fairmint/cadf/consumer").PollState} PollState
 * @typedef {import("@fairmint/cadf/consumer").ItemStoreState} ItemStoreState
 * @typedef {import("@fairmint/cadf/consumer").CadfItem} CadfItem
 * @typedef {{ poll: PollState | null, store: ItemStoreState | null }} FeedState
 */

/** @returns {Promise<Record<string, FeedState>>} */
async function readState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8"));
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return {};
    throw e;
  }
}

/**
 * Written to a temporary file and renamed, so a crash never leaves half a state file.
 * @param {Record<string, FeedState>} state
 */
async function writeState(state) {
  await writeFile(`${STATE_FILE}.tmp`, `${JSON.stringify(state)}\n`);
  await rename(`${STATE_FILE}.tmp`, STATE_FILE);
}

/** @param {CadfItem} item */
function outputLine(item) {
  return `${JSON.stringify({
    item_id: item.item_id,
    replaces: item.replaces ?? null,
    feed_id: item.feed_id,
    metric: item.metric,
    dimensions: item.dimensions,
    value: item.value,
    unit: item.unit,
    as_of: item.as_of,
    value_as_of: item.release.value_as_of,
    next_release_not_before: item.release.next_release_not_before,
    item,
  })}\n`;
}

async function main() {
  await mkdir(DATA_DIR, { recursive: true });

  // 1. Discovery: every other URL (feed pages, archive, methodology) comes from it.
  const discovery = await discover(BASE_URL);
  const feed = selectFeed(discovery, FEED_ID || undefined);
  const key = `${BASE_URL} ${feed.feed_id}`;

  // 2. The stored cursor and item store for this base URL and feed.
  const all = await readState();
  const saved = all[key] ?? { poll: null, store: null };
  const store = saved.store ? ItemStore.fromJSON(saved.store) : new ItemStore();

  // 3. Poll from the cursor (`start` the first time, with If-None-Match after an
  //    empty page), verify every item and bind it to its archived snapshot, and
  //    add it to the store: replays are skipped, conflicts flagged.
  const result = await syncFeed({ discovery, feed, store, state: saved.poll });

  let failed = 0;
  let lines = "";
  /** @type {Set<string>} */
  const written = new Set();
  for (const { raw, verification, archiveProblems, added } of result.items) {
    const ok = verification.ok && archiveProblems.length === 0;
    if (!ok) {
      failed++;
      const problems = [
        ...Object.entries(verification.checks).flatMap(([name, c]) =>
          c.status === "fail" ? c.problems.map((p) => `${name}: ${p}`) : [],
        ),
        ...archiveProblems.map((p) => `archive: ${p}`),
      ];
      console.error(`NOT VERIFIED ${String(raw.item_id)}: ${problems.join("; ")}`);
    }
    // New and verified, or a held copy that failed earlier and this replay of it passed.
    // Never an id in conflict: no copy of it is used, whichever one verified.
    const verifiedNow = added.outcome === "added" || (added.outcome === "replay" && added.upgraded);
    const id = verification.item?.item_id;
    if (
      verifiedNow &&
      ok &&
      verification.item &&
      id !== undefined &&
      !written.has(id) &&
      !store.conflicts().has(id)
    ) {
      written.add(id);
      lines += outputLine(verification.item);
    }
  }
  // Held copies that failed earlier (say on a network error) and passed this run's re-check.
  for (const id of result.upgraded) {
    if (written.has(id) || store.conflicts().has(id)) continue;
    const copy = store.copiesOf(id).find((c) => c.verified);
    if (!copy) continue;
    written.add(id);
    lines += outputLine(/** @type {CadfItem} */ (/** @type {unknown} */ (copy.raw)));
  }
  for (const id of result.newlyConflicted)
    console.error(`CONFLICT ${id}: served with two different contents; no copy is used`);
  // A page's supersessions are not signed: they retire nothing on their own.
  // Only a verified correction whose signed `replaces` names the item does.
  // Every one the store holds is reported, from this poll or an earlier one
  // (`result.unconfirmedSupersessions` covers only the pages this poll read).
  for (const s of store.unconfirmedSupersessions())
    console.error(
      `UNCONFIRMED SUPERSESSION ${s.item_id} -> ${s.replaced_by}: no verified correction signs it; ${s.item_id} stays effective`,
    );

  // 4. Items first, then the cursor: after a crash in between, the next run
  //    polls the same items again. Readers of items.jsonl dedupe on item_id.
  if (lines) await appendFile(ITEMS_FILE, lines);
  all[key] = { poll: result.state, store: store.toJSON() };
  await writeState(all);

  const effective = store.effective();
  const corrections = effective.filter((s) => typeof s.raw.replaces === "string").length;
  console.log(
    `${feed.feed_id}: ${result.notModified ? "not modified" : `${result.items.length} received`}, ` +
      `${result.items.filter((i) => i.added.outcome === "added").length} new, ` +
      `${result.items.filter((i) => i.added.outcome === "replay").length} replays skipped, ` +
      `${effective.length} effective (${corrections} corrections)`,
  );
  const unverified = store.unverified();
  if (unverified.length > 0)
    console.error(
      `${unverified.length} held ${unverified.length === 1 ? "copy is" : "copies are"} not verified yet: ` +
        `${[...new Set(unverified.map((c) => c.item_id))].join(", ")} (checked again on the next run)`,
    );
  return failed > 0 || unverified.length > 0 || store.conflicts().size > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  },
);
