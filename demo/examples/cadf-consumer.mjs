#!/usr/bin/env node
// @ts-check
/**
 * A CADF consumer to run on a schedule (cron, a scheduled job). Each run reads only
 * what the feed published since the last one, verifies it, and appends every item
 * that became usable to items.jsonl. Node.js 22 or later.
 *
 *   npm install @fairmint/cadf
 *   CADF_BASE_URL=https://publisher.example CADF_FEED_ID=its-feed node cadf-consumer.mjs
 *
 * In CADF_DATA_DIR (default ./cadf-data):
 *   state.json   the cursor and every copy received (feed.toJSON())
 *   items.jsonl  one verified item per line, append-only; a correction carries `replaces`
 *
 * Exit code 0 when everything is verified; 1 when an item failed a check, a copy is
 * still not verified (each run checks it again), its log or head did not check, or an
 * item_id was served with two different signed contents; 2 when the feed could not be read: nothing is saved, so
 * the next run retries from the same place.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { followFeed } from "@fairmint/cadf";

const BASE_URL = process.env.CADF_BASE_URL || "https://feed.example.com";
const FEED_ID = process.env.CADF_FEED_ID || "example-equity";
const DATA_DIR = process.env.CADF_DATA_DIR || "cadf-data";
const STATE_FILE = join(DATA_DIR, "state.json");

async function readState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8"));
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
    throw e;
  }
}

async function main() {
  await mkdir(DATA_DIR, { recursive: true });
  const feed = followFeed(BASE_URL, { feedId: FEED_ID, state: await readState() });
  const result = await feed.sync();

  for (const item of result.items)
    if (!item.ok)
      console.error(
        `NOT VERIFIED ${item.verification.itemId ?? "(no item_id)"}: ${item.problems.join("; ")}`,
      );
  for (const reason of result.blocked) console.error(`HELD BACK ${reason}`);
  if (result.unserved.length > 0)
    console.error(
      `LEFT OUT of the feed's pages, taken from its archive: ${result.unserved.join(", ")}`,
    );
  for (const id of result.newlyConflicted)
    console.error(`CONFLICT ${id}: served with two different signed contents; neither is used`);
  // Page supersessions are not signed: only a verified correction retires an item.
  for (const s of feed.store.unconfirmedSupersessions())
    console.error(
      `UNCONFIRMED SUPERSESSION ${s.item_id} -> ${s.replaced_by}: ${s.item_id} stays in use`,
    );

  // Items first, then the state: after a crash in between, the next run appends the
  // same items again, so readers of items.jsonl dedupe on item_id.
  const lines = result.newlyEffective.map((item) => `${JSON.stringify(item)}\n`).join("");
  if (lines) await appendFile(join(DATA_DIR, "items.jsonl"), lines);
  await writeFile(`${STATE_FILE}.tmp`, JSON.stringify(feed.toJSON()));
  await rename(`${STATE_FILE}.tmp`, STATE_FILE);

  const { pending } = result;
  console.log(
    `${feed.feedId}: ${result.notModified ? "not modified" : `${result.items.length} received`}, ` +
      `${result.newlyEffective.length} newly verified, ${feed.items().length} in use`,
  );
  if (pending > 0)
    console.error(`${pending} copies not verified yet: checked again on the next run`);
  const failed = result.items.some((item) => !item.ok);
  return failed || !result.ok || feed.store.conflicts().size > 0 ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 2;
  },
);
