#!/usr/bin/env node
/**
 * `cadf validate <base-url>`: validates a served CADF feed. Exit code 0 when
 * every check passes, 1 when any fails, 2 on a usage error.
 *
 * Options:
 *   --ledger            also check each declaration on Canton (Ledger JSON API v2;
 *                       configuration from CADF_LEDGER_* environment variables)
 *   --disclosure        with --ledger: check as any party (CADF_LEDGER_ACT_AS)
 *                       through explicit disclosure instead of reading as the
 *                       publisher or an observer; each check is a transaction
 *   --since <cursor>    also walk the feed from this cursor to the end
 *   --date <YYYY-MM-DD> also check this archive date (repeatable)
 *   --feed <feed_id>    only this feed of the discovery document
 *   --profile <file>    an extra profile.json (repeatable)
 *   --max-pages <n>     page limit per walk (default 1000)
 *   --json              print the report as JSON
 *   --verbose           list passed checks too
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  declarationFetcherFromEnv,
  disclosureFetcherFromEnv,
  type Env,
  LEDGER_ENV,
} from "./cli-env.js";
import { DATE_RE } from "./core/types.js";
import { errorText } from "./internal/util.js";
import { parseProfile } from "./validate/profiles.js";
import { formatReport } from "./validate/report.js";
import { type ValidateOptions, validateFeed } from "./validate/validator.js";

const USAGE = `usage: cadf validate <base-url> [--ledger [--disclosure]] [--since <cursor>] [--date <YYYY-MM-DD>]...
                     [--feed <feed_id>] [--profile <profile.json>]... [--max-pages <n>] [--json] [--verbose]

--ledger reads ${LEDGER_ENV.url}, and ${LEDGER_ENV.token} or ${LEDGER_ENV.tokenUrl} with
${LEDGER_ENV.clientId}/${LEDGER_ENV.clientSecret} (optionally ${LEDGER_ENV.audience}/${LEDGER_ENV.scope}),
and optionally ${LEDGER_ENV.readAs}: it reads each declaration as the publisher or an observer.
--ledger --disclosure checks each declaration as any party instead: ${LEDGER_ENV.actAs} names it
(optionally ${LEDGER_ENV.userId}), and it submits one CadfDeclaration_Check per declaration with the
served created_event_blob as a disclosed contract.`;

function parseCliArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      ledger: { type: "boolean" },
      disclosure: { type: "boolean" },
      since: { type: "string" },
      date: { type: "string", multiple: true },
      feed: { type: "string" },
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
  if (positionals[0] !== "validate" || positionals.length !== 2 || !positionals[1]) {
    out.stderr(`${USAGE}\n`);
    return 2;
  }
  const baseUrl = positionals[1];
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
  const options: ValidateOptions = { baseUrl };
  try {
    if (values.ledger)
      options.ledger = values.disclosure
        ? disclosureFetcherFromEnv(env)
        : declarationFetcherFromEnv(env);
    if (values.profile)
      options.profiles = values.profile.map((f) => parseProfile(readFileSync(f, "utf8")));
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
  return report.ok ? 0 : 1;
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
