#!/usr/bin/env node
/**
 * `cadf validate <base-url>`: validates a served CADF feed. Exit code 0 when
 * every check passes, 1 when any fails, 2 on a usage error or when the
 * --state file cannot be written (the report is printed first).
 * `cadf serve` runs the reference publisher service (docs/publishing.md).
 *
 * Options:
 *   --state <file>      heads recorded on earlier runs: each feed's log must
 *                       extend them; the file is created, then updated with
 *                       the head of each feed that passed VERIFY "Check the
 *                       log" step 4 this run (every feed page walked read,
 *                       its envelope checked against discovery). When
 *                       discovery lists a feed or a key id twice, no feed of
 *                       that document records a head. A feed with recorded
 *                       heads that discovery no longer lists fails, and its
 *                       heads are kept
 *   --ledger            also check on Canton (Ledger JSON API v2; configuration
 *                       from CADF_LEDGER_* environment variables): a feed's head
 *                       and the fork check, or each declaration of a feed that
 *                       keeps them active
 *   --disclosure        with --ledger: check as any party (CADF_LEDGER_ACT_AS)
 *                       through explicit disclosure instead of reading as the
 *                       publisher or an observer; each check is a transaction
 *   --since <cursor>    also walk the feed from this cursor to the end
 *   --date <YYYY-MM-DD> also check this archive date (repeatable)
 *   --feed <feed_id>    only this feed of the discovery document
 *   --cns <name> --scan-url <url>
 *                       start from a CNS name instead of <base-url>
 *   --profile <file>    an extra profile.json (repeatable)
 *   --max-pages <n>     page limit per walk (default 1000)
 *   --json              print the report as JSON
 *   --verbose           list passed checks too
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  declarationFetcherFromEnv,
  disclosureFetcherFromEnv,
  type Env,
  LEDGER_ENV,
} from "./cli-env.js";
import { DATE_RE } from "./core/types.js";
import { errorText, isRecord } from "./internal/util.js";
import type { RecordedHead } from "./validate/log.js";
import { parseProfile } from "./validate/profiles.js";
import { formatReport } from "./validate/report.js";
import { type ValidateOptions, validateFeed } from "./validate/validator.js";

const USAGE = `usage: cadf validate (<base-url> | --cns <name> --scan-url <url>) [--state <file>] [--ledger [--disclosure]] [--since <cursor>]
                     [--date <YYYY-MM-DD>]... [--feed <feed_id>] [--profile <profile.json>]...
                     [--max-pages <n>] [--json] [--verbose]
       cadf serve   (the reference publisher service, configured from CADF_* variables: docs/publishing.md)

--cns starts from a CNS name: the entry is read from the Scan API at --scan-url (SPEC 9.1), its url
is the discovery URL, and discovery must name the entry's owner as its publisher.

--state names a JSON file of the heads (feed, log size, root) seen on earlier runs. Each feed's log
must extend every one of them; the file is created if missing. A feed's head is added when its log,
ledger and fork checks, the ledger and prefix check of each declaration looked up, every feed page
walked (read, and its envelope matching discovery), every archive and snapshot checked and the
binding of every copy of an item the feed served whose own checks passed all passed. An archive that
cannot be read holds it back when it was asked for with --date or the log has an entry of its date;
an item failing only its own checks, or a failure in another feed, does not. When discovery lists a
feed or a key id twice, no feed of that document records a head. A feed with recorded heads that
discovery no longer lists fails, and its heads are kept. Run on a schedule with the same file:
a head never recorded protects nothing.
--ledger reads ${LEDGER_ENV.url}, and ${LEDGER_ENV.token} or ${LEDGER_ENV.tokenUrl} with
${LEDGER_ENV.clientId}/${LEDGER_ENV.clientSecret} (optionally ${LEDGER_ENV.audience}/${LEDGER_ENV.scope}),
and optionally ${LEDGER_ENV.readAs}: it reads as the publisher or an observer. In a feed with a log it
checks the head once (active, with the log's root and size), lists the feed's active declarations
for forks, and passes each archived snapshot whose entry is in the head's log; in a feed that keeps
every declaration active it checks each declaration.
--ledger --disclosure checks as any party instead: ${LEDGER_ENV.actAs} names it (optionally
${LEDGER_ENV.userId}), and it submits one CadfDeclaration_Check per head (or per declaration) with the
served created_event_blob as a disclosed contract. It cannot list contracts, so it runs no fork check.`;

function parseCliArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      state: { type: "string" },
      ledger: { type: "boolean" },
      disclosure: { type: "boolean" },
      since: { type: "string" },
      date: { type: "string", multiple: true },
      feed: { type: "string" },
      cns: { type: "string" },
      "scan-url": { type: "string" },
      profile: { type: "string", multiple: true },
      "max-pages": { type: "string" },
      json: { type: "boolean" },
      verbose: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}

/** Where `main` writes: the process's streams by default. */
export interface CliOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

const processOutput: CliOutput = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

/** Runs `cadf` with `argv` (without the node and script paths) and returns the exit code. */
export async function main(
  argv: readonly string[],
  env: Env = process.env,
  out: CliOutput = processOutput,
): Promise<number> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv);
  } catch (e) {
    out.stderr(`${errorText(e)}\n${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    out.stdout(`${USAGE}\n`);
    return 0;
  }
  if (positionals[0] === "serve") {
    // `serve` is configured from the environment only; a validate option here is a mistake.
    if (positionals.length !== 1 || Object.keys(values).length > 0) {
      out.stderr(`cadf serve takes no arguments or options\n${USAGE}\n`);
      return 2;
    }
    return serve(env, out);
  }
  const byCns = values.cns !== undefined;
  if (
    positionals[0] !== "validate" ||
    positionals.length !== (byCns ? 1 : 2) ||
    (!byCns && !positionals[1])
  ) {
    out.stderr(`${USAGE}\n`);
    return 2;
  }
  if (
    byCns !== (values["scan-url"] !== undefined) ||
    (byCns && (!values.cns || !values["scan-url"]))
  ) {
    out.stderr(`--cns <name> and --scan-url <url> go together, in place of <base-url>\n${USAGE}\n`);
    return 2;
  }
  for (const d of values.date ?? []) {
    if (!DATE_RE.test(d)) {
      out.stderr(`--date ${d} is not YYYY-MM-DD\n`);
      return 2;
    }
  }
  const maxPages = values["max-pages"] === undefined ? undefined : Number(values["max-pages"]);
  if (maxPages !== undefined && (!Number.isInteger(maxPages) || maxPages < 1)) {
    out.stderr("--max-pages must be a positive integer\n");
    return 2;
  }
  if (values.disclosure && !values.ledger) {
    out.stderr(`--disclosure needs --ledger\n${USAGE}\n`);
    return 2;
  }
  const options: ValidateOptions =
    values.cns !== undefined && values["scan-url"] !== undefined
      ? { cns: { name: values.cns, scanUrl: values["scan-url"] } }
      : { baseUrl: positionals[1] };
  try {
    if (values.ledger)
      options.ledger = values.disclosure
        ? disclosureFetcherFromEnv(env)
        : declarationFetcherFromEnv(env);
    if (values.profile)
      options.profiles = values.profile.map((f) => parseProfile(readFileSync(f, "utf8")));
    if (values.state !== undefined) options.recordedHeads = readState(values.state);
  } catch (e) {
    out.stderr(`${errorText(e)}\n`);
    return 2;
  }
  if (values.since !== undefined) options.since = values.since;
  if (values.date) options.dates = values.date;
  if (values.feed !== undefined) options.feedId = values.feed;
  if (maxPages !== undefined) options.maxPages = maxPages;
  if (values.verbose) options.verbose = true;

  const report = await validateFeed(options);
  out.stdout(`${values.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
  if (values.state !== undefined) {
    try {
      writeState(values.state, report.heads);
    } catch (e) {
      out.stderr(`--state ${values.state} could not be written: ${errorText(e)}\n`);
      return 2;
    }
  }
  return report.ok ? 0 : 1;
}

/**
 * `cadf serve`: the reference publisher service, configured from the environment
 * (docs/publishing.md). Runs until SIGINT or SIGTERM.
 */
async function serve(env: Env, out: CliOutput): Promise<number> {
  const { serviceConfigFromEnv } = await import("./service/config.js");
  const { startService } = await import("./service/service.js");
  let service: Awaited<ReturnType<typeof startService>>;
  const line = (level: string) => (message: string, data?: Record<string, unknown>) =>
    out.stdout(`${JSON.stringify({ level, message, ...data })}\n`);
  try {
    service = await startService(serviceConfigFromEnv(env), {
      env,
      log: { info: line("info"), warn: line("warn"), error: line("error") },
    });
  } catch (e) {
    out.stderr(`${errorText(e)}\n`);
    return 2;
  }
  out.stdout(
    `${JSON.stringify({ level: "info", message: "serving", baseUrl: service.baseUrl, port: service.port })}\n`,
  );
  await new Promise<void>((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => done());
  });
  await service.close();
  return 0;
}

/** The `--state` file: `{ "heads": [...] }`. A missing file is an empty state. */
function readState(file: string): RecordedHead[] {
  if (!existsSync(file)) return [];
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`--state ${file} is not JSON: ${errorText(e)}`);
  }
  const heads = isRecord(state) ? state.heads : undefined;
  if (!Array.isArray(heads) || !heads.every(isRecordedHead))
    throw new Error(
      `--state ${file} is not { "heads": [{ feed_id, size, root, contract_id, seen_at }] }`,
    );
  return heads;
}

function isRecordedHead(h: unknown): h is RecordedHead {
  return (
    isRecord(h) &&
    ["feed_id", "size", "root", "contract_id", "seen_at"].every((k) => typeof h[k] === "string")
  );
}

/** Written beside the file and renamed over it, so a failed write keeps the saved heads. */
function writeState(file: string, heads: readonly RecordedHead[]): void {
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ heads }, null, 2)}\n`);
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

const invoked = process.argv[1] ?? "";
if (/(^|[\\/])(cli\.(ts|js)|cadf)$/.test(invoked)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`cadf: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      process.exit(2);
    },
  );
}
