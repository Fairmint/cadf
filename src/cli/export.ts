/**
 * `cadf export`: a feed's verified items as rows, for a reader that does not
 * run JavaScript. It is `followFeed` with a sink behind it.
 *
 * Only effective items are written: verified, not in conflict, corrections
 * applied. Rows are delivered in one of two ways, and the state file says
 * which, because one state cannot serve both:
 *
 * - `new`: rows on stdout, each when its item becomes effective. With a state,
 *   a run prints only what is new since the last. Rows go out before the state
 *   is saved, so a crash repeats rows and never skips one.
 * - `whole`: a file (`--out`) that holds every effective item whatever was
 *   delivered before, or the values of `--latest` and the table. A run looks
 *   at everything the state holds, so nothing depends on what earlier runs wrote.
 */

import { existsSync } from "node:fs";
import { type Env, FEED_TOKEN_HELP, LEDGER_ENV_HELP } from "../cli-env.js";
import {
  ConsumerError,
  discoverByCns,
  type FollowedFeed,
  type FollowOptions,
  type FollowState,
  followFeed,
  itemCsvHeader,
  itemCsvRow,
  itemJsonlLine,
  type SyncResult,
} from "../consumer/index.js";
import type { CadfItem } from "../core/types.js";
import { printable } from "../internal/printable.js";
import { errorText, isRecord } from "../internal/util.js";
import { csvFileSink, jsonlFileSink } from "../sinks/index.js";
import { parseRevision } from "../validate/checks.js";
import { type CliOutput, type Command, OutputError, UsageError } from "./command.js";
import { replaceFile, writtenPath } from "./files.js";
import {
  countOf,
  DOCS_URL,
  expectedOf,
  type FeedSource,
  feedFetchOf,
  feedSourceOf,
  ledgerOf,
  parseOptions,
  profilesOf,
  readOptionFile,
  timeoutOf,
} from "./options.js";
import { itemTable } from "./table.js";

/** Every option `cadf export` takes; docs/cli.md and the help list each (a test compares them). */
export const EXPORT_OPTIONS = {
  feed: { type: "string" },
  format: { type: "string" },
  out: { type: "string" },
  state: { type: "string" },
  retired: { type: "string" },
  "keep-days": { type: "string" },
  latest: { type: "boolean" },
  party: { type: "string" },
  network: { type: "string" },
  cns: { type: "string" },
  "scan-url": { type: "string" },
  ledger: { type: "boolean" },
  disclosure: { type: "boolean" },
  profile: { type: "string", multiple: true },
  "max-pages": { type: "string" },
  "max-log-pages": { type: "string" },
  timeout: { type: "string" },
} as const;

const HELP = `usage: cadf export <base-url> [options]
       cadf export --cns <name> --scan-url <url> [options]

Reads a feed, verifies every item, and writes the verified ones: rows to stdout or a file,
everything about the run to stderr. An item that is not verified is never written.

What to write:
  --feed <feed_id>       the feed (required when the publisher serves several)
  --latest               only the newest value of each series
  --format <format>      jsonl (default), csv, or table (to read, not to load)
  --out <file>           a file that holds every verified item, one row each. New rows are appended,
                         and a row already there is never written twice. With --latest the file is
                         replaced. The format follows a .csv name when --format is not given
  --state <file>         what was read so far. Created when missing, and saved after the rows. The next
                         run reads on from there, and prints only new rows when there is no --out
  --retired <file>       with --state: the item_id of every item that is no longer in effect (corrected,
                         withdrawn, or signed twice with different content), one per line. Replaced on
                         each run
  --keep-days <n>        with --state: keep the newest n days of values in the state, and only the id and
                         hash of older items, so that it stays small. For new rows on stdout and
                         --latest: not with an --out file or a table of every item

Who publishes it:
  --party <party-id>     refuse a feed whose discovery names another publisher party
  --network <name>       refuse a feed on another network (mainnet, devnet, ...)
  --cns <name>           start from this CNS name; discovery must name the entry's owner
  --scan-url <url>       with --cns: the Scan API to read the entry from

How to verify it:
  --ledger               also confirm the feed's head on Canton, reading as the publisher or an observer
  --disclosure           with --ledger: check as any party, by explicit disclosure (a transaction)
  --profile <file>       an extra profile.json (repeatable)

Limits:
  --timeout <seconds>    end the run after this long; what was written and saved before stays
  --max-pages <n>        feed pages read before rows are written and the state is saved (default 1000)
  --max-log-pages <n>    log pages read (default 1000)

  -h, --help             print this

${FEED_TOKEN_HELP}

--ledger reads these environment variables:
${LEDGER_ENV_HELP}

Exit codes:
  0  every item read is verified and written
  1  the rows written are verified, but others are held back or were refused (stderr says why)
  2  a usage error, or a file could not be written
  3  the feed could not be read, or is not the publisher asked for; run again
  141  the program reading stdout closed it

A correction is a new row with a higher revision; the row it corrects stays in the file. One that has no
value withdraws the value it replaces. --retired lists the rows to skip. A run that was stopped may print
rows again: item_id is the key to drop repeats on.

Examples:
  cadf export https://feed.example.com --latest --format table
  cadf export https://feed.example.com --state cadf-state.json --out cadf-items.csv

Reference: ${DOCS_URL}/cli.md`;

const FORMATS = ["jsonl", "csv", "table"] as const;
type Format = (typeof FORMATS)[number];

/** How a run's rows reach their reader; see the module comment. */
type Delivery = "new" | "whole";

interface Output {
  readonly delivery: Delivery;
  /** True when a run writes every effective item, which a compacted state does not hold. */
  readonly everyItem: boolean;
  /** Called after each sync, before the state is saved; returns the rows written. */
  step(feed: FollowedFeed, result: SyncResult): Promise<number>;
  /** Called once the feed was read to its end; returns the rows written. */
  end(feed: FollowedFeed): Promise<number>;
}

/** Runs `write` on the file of `option`, naming both when it fails. */
async function writing<T>(option: string, file: string, write: () => Promise<T> | T): Promise<T> {
  try {
    return await write();
  } catch (e) {
    throw new OutputError(`${option} ${file} could not be written: ${errorText(e)}`);
  }
}

function formatOf(value: string | undefined, out: string | undefined): Format {
  if (value === undefined) return out !== undefined && /\.csv$/i.test(out) ? "csv" : "jsonl";
  const format = FORMATS.find((f) => f === value);
  if (!format) throw new UsageError(`--format must be ${FORMATS.join(", ")}, not ${value}`);
  return format;
}

const ROWS = {
  jsonl: { header: "", row: itemJsonlLine, sink: jsonlFileSink },
  csv: { header: itemCsvHeader(), row: itemCsvRow, sink: csvFileSink },
} as const;

/** Rows as they become effective, a CSV header first: also when there is no row to follow it. */
function printNew(format: "jsonl" | "csv", out: CliOutput): Output {
  const { header, row } = ROWS[format];
  let started = false;
  return {
    delivery: "new",
    everyItem: false,
    async step(_, { newlyEffective }) {
      const text = (started ? "" : header) + newlyEffective.map(row).join("");
      started = true;
      if (text !== "") out.stdout(text);
      await out.flush?.();
      return newlyEffective.length;
    },
    end: async () => 0,
  };
}

/**
 * A file every effective item is in. It is offered all of them at each step
 * and the sink skips those it has, so a file that was deleted, moved or cut
 * short by a crash is whole again after the next run.
 */
async function appendTo(file: string, format: "jsonl" | "csv"): Promise<Output> {
  let sink: Awaited<ReturnType<typeof jsonlFileSink>>;
  try {
    sink = await ROWS[format].sink(file);
  } catch (e) {
    throw new UsageError(`--out ${errorText(e)}`);
  }
  return {
    delivery: "whole",
    everyItem: true,
    step: (feed) =>
      writing("--out", file, () => sink.write(feed.store.effective().map((c) => c.item))),
    // With nothing to write yet, a loader still finds a file.
    async end() {
      if (!existsSync(file))
        await writing("--out", file, () => replaceFile(file, ROWS[format].header));
      return 0;
    },
  };
}

/** One text of the items at the end of the run, printed or put in place of `file`. */
function writeOnce(
  file: string | undefined,
  latest: boolean,
  textOf: (items: readonly CadfItem[]) => string,
  out: CliOutput,
): Output {
  return {
    delivery: "whole",
    everyItem: !latest,
    step: async () => 0,
    async end(feed) {
      const items = latest ? feed.latest() : feed.items();
      if (file !== undefined) await writing("--out", file, () => replaceFile(file, textOf(items)));
      else out.stdout(textOf(items));
      return items.length;
    },
  };
}

function outputOf(
  options: { format: Format; latest: boolean; file: string | undefined },
  out: CliOutput,
): Output | Promise<Output> {
  const { format, latest, file } = options;
  if (format === "table") {
    if (file !== undefined)
      throw new UsageError("--format table is for reading: use csv or jsonl with --out");
    return writeOnce(undefined, latest, itemTable, out);
  }
  if (latest) {
    const { header, row } = ROWS[format];
    return writeOnce(file, latest, (items) => header + items.map(row).join(""), out);
  }
  return file === undefined ? printNew(format, out) : appendTo(file, format);
}

/**
 * Reads the `--state` file: a `FollowState`, with the delivery its rows were
 * given to. Null when there is no file yet. A state one delivery advanced is
 * refused by the other: `new` would never print the rows a `whole` run read.
 */
function readState(file: string, delivery: Delivery): FollowState | null {
  if (!existsSync(file)) return null;
  const text = readOptionFile("--state", file);
  let state: unknown;
  try {
    state = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--state ${file} is not JSON: ${errorText(e)}`);
  }
  if (!isRecord(state) || !("store" in state))
    throw new UsageError(`--state ${file} is not a state cadf export saved`);
  const before = state.delivery;
  if (before !== undefined && before !== delivery)
    throw new UsageError(
      `--state ${file} belongs to a run that ${
        before === "new" ? "prints new rows" : "writes --out, --latest or a table"
      }, and rows would be missed if this one used it too: give it a state file of its own`,
    );
  // `followFeed` checks the rest.
  return state as unknown as FollowState;
}

/**
 * The ids held that are verified and not in effect: corrected, taken back by a
 * withdrawal, or in conflict. A withdrawal in effect is not one: its row has
 * no value.
 */
function retiredIds({ store }: FollowedFeed): string[] {
  const inEffect = store.effectiveIds();
  const ids = [...store.compactedIds(), ...store.verified().map((c) => c.itemId)];
  return [...new Set(ids)].filter((id) => !inEffect.has(id));
}

/** The ids as a one-column CSV: an id of an item with two dimensions holds a comma. */
function retiredText(ids: readonly string[]): string {
  return ["item_id", ...ids.map((id) => (/[",]/.test(id) ? `"${id.replaceAll('"', '""')}"` : id))]
    .map((line) => `${line}\r\n`)
    .join("");
}

/** The metric and date an item states, whatever its revision. */
const statementOf = (id: string): string => parseRevision(id)?.base ?? id;

/** What a run has to say besides its rows. Its last sync tells what is held back. */
class Notes {
  private rows = 0;
  private rejectedBefore: number;
  private readonly rejected: string[] = [];
  private readonly lost: string[] = [];
  private readonly withdrawn: string[] = [];
  private readonly unserved: string[] = [];
  private readonly series: string[] = [];
  private last: SyncResult | null = null;

  constructor(private readonly feed: FollowedFeed) {
    this.rejectedBefore = feed.store.rejected().length;
  }

  /** True once a sync finished, so that there is something to say. */
  get synced(): boolean {
    return this.last !== null;
  }

  addRows(n: number): void {
    this.rows += n;
  }

  addSync(result: SyncResult): void {
    this.last = result;
    // Not spread into the call: after a long gap there can be more than a call takes.
    for (const id of result.unserved) this.unserved.push(id);
    for (const problem of result.seriesProblems) this.series.push(problem);
    const refused = result.items.filter(
      (i) => i.status === "rejected" && i.added.outcome !== "replay",
    );
    for (const i of refused)
      this.rejected.push(`${i.added.itemId ?? "an item with no id"}: ${i.problems.join("; ")}`);
    // A copy held until now can be refused too: its key was never published. So can one of an archive.
    const others = result.rejected - this.rejectedBefore - refused.length;
    if (others > 0)
      this.rejected.push(
        `${others} item(s) held back by earlier runs, or left out of the feed's pages`,
      );
    this.rejectedBefore = result.rejected;
    // An item a correction replaced has a successor in effect; these have none.
    // `feed.items()` lacks the ones `--keep-days` dropped.
    const stated = new Set([...this.feed.store.effectiveIds()].map(statementOf));
    const gone = new Set([...result.noLongerEffective, ...result.newlyConflicted]);
    const taken = this.feed.store.withdrawnIds();
    for (const id of gone) if (!taken.has(id) && !stated.has(statementOf(id))) this.lost.push(id);
    // Those this run took out, and those it read with their withdrawal.
    const replaced = result.newlyEffective.flatMap((i) => (i.withdrawn ? (i.replaces ?? []) : []));
    for (const id of new Set([...replaced, ...[...taken].filter((t) => gone.has(t))]))
      this.withdrawn.push(id);
  }

  /** True when every item read is verified and written, and none loses or contradicts a value. */
  get ok(): boolean {
    return (
      this.last?.ok === true &&
      this.last.stale === null &&
      this.rejected.length === 0 &&
      this.lost.length === 0 &&
      this.series.length === 0
    );
  }

  text(): string {
    const last = this.last;
    const lines: string[] = [];
    const list = (title: string, entries: readonly string[]) => {
      if (entries.length === 0) return;
      lines.push(title, ...entries.slice(0, MAX_LISTED).map((e) => `  ${e}`));
      if (entries.length > MAX_LISTED) lines.push(`  and ${entries.length - MAX_LISTED} more`);
    };
    if (last && !last.ok)
      list(
        `held back: ${last.pending} item(s) not verified yet, and not written; the next run checks them again`,
        last.blocked,
      );
    list("refused: an item failed a check for good, and is never written", this.rejected);
    list(
      "contradicted: the publisher signed two different items under this id, or as its correction, so the value is unknown; drop its row",
      this.lost,
    );
    list(
      "withdrawn: the publisher took these values back, so drop their rows; the row that says so has no value",
      this.withdrawn,
    );
    if (last?.stale != null) lines.push(`stale: ${last.stale}`);
    list(
      "warning: the feed's pages left out items its log lists; they were read from the archive",
      this.unserved,
    );
    list(
      "changed: the publisher signed items that contradict each other, with no correction; both are written, so ask the publisher which is right",
      this.series,
    );
    lines.push(
      `${this.rows} row(s) written; ${this.feed.store.effectiveIds().size} verified item(s) read from ${
        this.feed.feedId ?? "the feed"
      } so far`,
    );
    return lines.map((l) => `${printable(l)}\n`).join("");
  }
}

/** Entries listed under one title on stderr. */
const MAX_LISTED = 20;

async function followerOf(
  source: FeedSource,
  state: FollowState | null,
  stateFile: string | undefined,
  options: FollowOptions,
): Promise<FollowedFeed> {
  let url: string;
  let cns: FollowOptions["cns"];
  if ("cns" in source) {
    const { name, scanUrl } = source.cns;
    ({ url, cns } = await discoverByCns(
      name,
      scanUrl,
      options.signal ? { signal: options.signal } : {},
    ));
  } else url = source.baseUrl;
  try {
    return followFeed(url, { ...options, state, ...(cns ? { cns } : {}) });
  } catch (e) {
    // Every other argument was checked, so it is the state that does not fit.
    throw new UsageError(
      stateFile === undefined ? errorText(e) : `--state ${stateFile}: ${errorText(e)}`,
    );
  }
}

/** The files a run writes, each option's own and no `--profile`: one over another would destroy it. */
/** One key for each file a path can mean, where a name's case may or may not matter. */
function fileKey(file: string): string {
  const path = writtenPath(file);
  // Usually these systems ignore case, and a file that is not there yet cannot tell.
  return process.platform === "win32" || process.platform === "darwin"
    ? path.normalize("NFC").toLowerCase()
    : path;
}

function checkFiles(
  values: Readonly<Record<"out" | "state" | "retired", string | undefined>>,
  profiles: readonly string[] = [],
) {
  const seen = new Map(profiles.map((file) => [fileKey(file), "profile"]));
  for (const [option, file] of Object.entries(values)) {
    if (file === undefined) continue;
    const path = fileKey(file);
    const other = seen.get(path);
    if (other !== undefined) throw new UsageError(`--${other} and --${option} name the same file`);
    seen.set(path, option);
  }
}

async function run(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
  const { values, positionals } = parseOptions(argv, EXPORT_OPTIONS);
  const source = feedSourceOf("export", positionals, values);
  const { state: stateFile, retired: retiredFile, out: file } = values;
  if (retiredFile !== undefined && stateFile === undefined)
    throw new UsageError("--retired needs --state: only a reader that kept its items can tell");
  checkFiles({ out: file, state: stateFile, retired: retiredFile }, values.profile);
  const keepDays = countOf("--keep-days", values["keep-days"]);
  if (keepDays !== undefined && stateFile === undefined)
    throw new UsageError("--keep-days needs --state: it makes the saved state smaller");
  const maxPages = countOf("--max-pages", values["max-pages"]);
  const maxLogPages = countOf("--max-log-pages", values["max-log-pages"]);
  const profiles = profilesOf(values.profile);
  const expect = expectedOf(values);
  const ledger = ledgerOf(values, env);
  const output = await outputOf(
    { format: formatOf(values.format, file), latest: values.latest ?? false, file },
    out,
  );
  if (keepDays !== undefined && output.everyItem)
    throw new UsageError(
      "--keep-days drops old values from the state, and --out and a table hold every item: use it for new rows on stdout, or with --latest",
    );
  const state = stateFile === undefined ? null : readState(stateFile, output.delivery);
  if (state?.store?.compacted?.length && output.everyItem)
    throw new UsageError(
      `--state ${stateFile} was made smaller with --keep-days, and no longer holds every item for --out or a table: use it with --latest, or start a new state file`,
    );
  const signal = timeoutOf(values.timeout);
  let notes: Notes | null = null;
  try {
    const feed = await followerOf(source, state, stateFile, {
      ...feedFetchOf(source, env),
      ...(values.feed !== undefined ? { feedId: values.feed } : {}),
      ...(maxPages !== undefined ? { maxPages } : {}),
      ...(maxLogPages !== undefined ? { maxLogPages } : {}),
      ...(profiles ? { profiles } : {}),
      ...(expect ? { expect } : {}),
      ...(ledger ? { ledger } : {}),
      ...(signal ? { signal } : {}),
    });
    notes = new Notes(feed);
    let result: SyncResult;
    do {
      result = await feed.sync();
      notes.addSync(result);
      // The rows, then the retired ids, then the state: stopped in between, the next run starts
      // from the older state and delivers the same again.
      notes.addRows(await output.step(feed, result));
      if (retiredFile !== undefined)
        await writing("--retired", retiredFile, () =>
          replaceFile(retiredFile, retiredText(retiredIds(feed))),
        );
      if (keepDays !== undefined) feed.store.compact({ keepDays });
      if (stateFile !== undefined)
        await writing("--state", stateFile, () =>
          replaceFile(
            stateFile,
            `${JSON.stringify({ ...feed.toJSON(), delivery: output.delivery })}\n`,
          ),
        );
    } while (!result.complete);
    notes.addRows(await output.end(feed));
    out.stderr(notes.text());
    return notes.ok ? 0 : 1;
  } catch (e) {
    if (!(e instanceof ConsumerError)) throw e;
    out.stderr(
      signal?.aborted
        ? `not finished after ${values.timeout} second(s) (--timeout): run again${
            stateFile === undefined ? "" : ", with a smaller --max-pages if it never gets further"
          }\n`
        : `cannot read the feed: ${printable(e.message)}\n`,
    );
    if (notes?.synced) out.stderr(notes.text());
    return 3;
  }
}

export const exportCommand: Command = {
  name: "export",
  summary: "write a feed's verified items as JSONL, CSV or a table",
  help: HELP,
  run,
};
