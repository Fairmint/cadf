import { open, readFile, realpath, stat, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ITEM_CSV_COLUMNS,
  type ItemSink,
  itemCsvHeader,
  itemCsvRow,
  itemJsonlLine,
} from "../consumer/sink.js";
import { parseStrictJson } from "../core/canonical-json.js";
import type { CadfItem } from "../core/types.js";
import { syncDirectory } from "../internal/sync-dir.js";
import { parseDocument } from "../validate/schemas.js";

/** A CSV text as records, and the offset just past the last record that ends in a line break. */
function parseCsv(text: string): { records: string[][]; end: number } {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || (c === "\r" && text[i + 1] === "\n")) {
      if (c === "\r") i++;
      row.push(field);
      records.push(row);
      row = [];
      field = "";
      end = i + 1;
    } else field += c;
  }
  return { records, end };
}

/** A file's text and its size in bytes; empty when there is no file. */
async function readIfExists(path: string): Promise<{ text: string; size: number }> {
  try {
    // A pipe or a device would never end, and holds no ids to skip.
    if (!(await stat(path)).isFile()) throw new Error(`${path}: not a regular file`);
    const bytes = await readFile(path);
    return { text: bytes.toString("utf8"), size: bytes.length };
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return { text: "", size: 0 };
    throw e;
  }
}

/** How every line of `itemJsonlLine` starts: `as_of` is required, and the first key in canonical order. */
const ITEM_LINE_START = '{"as_of":"';

/** A torn last record: the byte it starts at, and the size of the file that was read. */
interface TornTail {
  readonly start: number;
  readonly size: number;
}

/** The torn record after the first `end` characters of `text`, or null when there is none. */
function tornTail({ text, size }: { text: string; size: number }, end: number): TornTail | null {
  return end < text.length ? { start: Buffer.byteLength(text.slice(0, end)), size } : null;
}

/** Cuts the torn record off, unless something wrote to the file since it was read. */
async function cutTail(path: string, { start, size }: TornTail): Promise<void> {
  if ((await stat(path)).size !== size)
    throw new Error(`${path}: the file changed since it was opened`);
  await truncate(path, start);
}

/**
 * Appends `text` and waits until all of the file is on the disk, so a state
 * saved next never claims lost rows. The name of a new file is in its
 * directory, which is written on its own: `first` asks for that too. Behind a link it is
 * the directory of the file, not of the link.
 */
async function appendDurably(path: string, text: string, first: boolean): Promise<void> {
  const file = await open(path, "a");
  try {
    await file.appendFile(text);
    await file.sync();
  } finally {
    await file.close();
  }
  if (first) syncDirectory(dirname(await realpath(path)));
}

/**
 * A sink appending to `path`. `ids` are the item ids already in it, and
 * `prefix` is written before the first record of an empty file (a CSV header).
 * `torn` is cut off by a write, not before: a program that opens the sink and
 * then stops leaves the file as it was.
 * Calls run one after another, and after a failed append every call throws.
 */
function appender(
  path: string,
  ids: Set<string>,
  prefix: string,
  format: (item: CadfItem) => string,
  torn: TornTail | null,
): ItemSink {
  let prefixed = prefix === "";
  let tail = torn;
  let failed = false;
  /** False until a write synced the file: a process that was killed may have left rows in the cache only. */
  let settled = false;
  let queue: Promise<unknown> = Promise.resolve();
  const write = async (items: readonly CadfItem[]): Promise<number> => {
    // A failed append may have left part of a record. Appending after it would
    // glue the next record onto it, so only a reopened sink, which cuts the
    // torn tail off, may write again.
    if (failed) throw new Error(`${path}: an earlier write failed; open a new sink to resume`);
    const fresh = new Map<string, CadfItem>();
    for (const item of items) if (!ids.has(item.item_id)) fresh.set(item.item_id, item);
    // Rows that are in the file already count as written, so they must be on the disk too.
    if (fresh.size === 0 && !tail && (settled || ids.size === 0)) return 0;
    const text = [...fresh.values()].map(format).join("");
    try {
      if (tail) {
        await cutTail(path, tail);
        tail = null;
      }
      await appendDurably(path, prefixed ? text : prefix + text, !settled);
    } catch (e) {
      failed = true;
      throw e;
    }
    prefixed = true;
    settled = true;
    for (const id of fresh.keys()) ids.add(id);
    return fresh.size;
  };
  return {
    write(items) {
      const next = queue.then(() => write(items));
      queue = next.catch(() => {});
      return next;
    },
  };
}

/**
 * Appends items to a JSONL file, one canonical item per line
 * (`itemJsonlLine`). An item whose `item_id` is already in the file is
 * skipped, so a sync repeated after a crash adds no duplicate; a correction
 * is a new line carrying `replaces`, and the line it corrects stays. A last
 * line without its line break, left by a write that crashed, is cut off by the
 * first write.
 * It throws on a file with a line that is not a served-schema-valid CADF item,
 * and on one that holds only a text no item starts with. After a write fails,
 * the sink refuses further writes: open a new one to resume. The ids are held
 * in memory, and only one sink at a time may write a file.
 */
export async function jsonlFileSink(path: string): Promise<ItemSink> {
  const read = await readIfExists(path);
  const { text } = read;
  const end = text.lastIndexOf("\n") + 1;
  const ids = new Set<string>();
  for (const [n, line] of text.slice(0, end).split("\n").entries()) {
    if (line.trim() === "") continue;
    // Only a served-schema-valid item may reserve its id, or a stub row would make
    // the sink skip the real item.
    let item: CadfItem | undefined;
    try {
      const parsed = parseDocument("servedItem", parseStrictJson(line));
      if (parsed.ok) item = parsed.value;
    } catch {}
    if (!item) throw new Error(`${path}: line ${n + 1} is not a CADF item`);
    ids.add(item.item_id);
  }
  // With no item before it, the tail is a torn one of ours only when it starts like an item:
  // anything else is another file, and cutting it would empty that file.
  const tail = text.slice(end);
  if (ids.size === 0 && !tail.startsWith(ITEM_LINE_START) && !ITEM_LINE_START.startsWith(tail))
    throw new Error(`${path}: line ${text.split("\n").length} is not a CADF item`);
  return appender(path, ids, "", itemJsonlLine, tornTail(read, end));
}

/**
 * Appends items to a CSV file (RFC 4180, `ITEM_CSV_COLUMNS`, one header
 * record), with the idempotence of `jsonlFileSink`, keyed on the `item_id`
 * column. It throws on a file whose header is not the current columns, so a
 * file is never extended with rows of another layout.
 */
export async function csvFileSink(path: string): Promise<ItemSink> {
  const read = await readIfExists(path);
  const { text } = read;
  const { records, end } = parseCsv(text);
  const [header, ...rows] = records;
  if (header !== undefined && header.join(",") !== ITEM_CSV_COLUMNS.join(","))
    throw new Error(`${path}: the header is not the CADF item columns`);
  // With no complete header, the only tail a crashed write leaves is part of ours.
  if (header === undefined && !itemCsvHeader().startsWith(text))
    throw new Error(`${path}: the header is not the CADF item columns`);
  // A row reserves its id only with one cell per column and an id, so a stub row
  // cannot make the sink skip the real item. The count is of records, header first.
  for (const [n, row] of rows.entries())
    if (row.length !== ITEM_CSV_COLUMNS.length || !row[0])
      throw new Error(`${path}: line ${n + 2} is not a CADF item`);
  return appender(
    path,
    new Set(rows.map((r) => r[0] ?? "")),
    header ? "" : itemCsvHeader(),
    itemCsvRow,
    tornTail(read, end),
  );
}
