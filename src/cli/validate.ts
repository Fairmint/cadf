/**
 * `cadf validate`: checks a served feed (`validateFeed`), prints the report,
 * and keeps the recorded log heads and keys of `--state` between runs.
 */
import { existsSync } from "node:fs";
import { type Env, FEED_TOKEN_HELP, LEDGER_ENV_HELP } from "../cli-env.js";
import { SPEC_VERSION } from "../core/types.js";
import { errorText, isRecord } from "../internal/util.js";
import { isRecordedKey, type RecordedKey } from "../validate/keys.js";
import type { RecordedHead } from "../validate/log.js";
import { formatReport, type ValidationReport } from "../validate/report.js";
import { type ValidateOptions, validateFeed } from "../validate/validator.js";
import { type CliOutput, type Command, UsageError } from "./command.js";
import { replaceFile } from "./files.js";
import {
  countOf,
  DOCS_URL,
  expectedOf,
  feedFetchOf,
  feedSourceOf,
  instantOf,
  ledgerOf,
  parseOptions,
  profilesOf,
  readOptionFile,
  timeoutOf,
} from "./options.js";
import { installedVersion } from "./version.js";

/** Every option `cadf validate` takes; docs/cli.md and the help list each (a test compares them). */
export const VALIDATE_OPTIONS = {
  state: { type: "string" },
  since: { type: "string" },
  "as-of": { type: "string", multiple: true },
  feed: { type: "string" },
  "min-items": { type: "string" },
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
  json: { type: "boolean" },
  verbose: { type: "boolean" },
} as const;

const HELP = `usage: cadf validate <base-url> [options]
       cadf validate --cns <name> --scan-url <url> [options]

Checks a served feed: discovery, its newest page, the archives, the history log, and every item's
signature, inclusion proof, methodology and profile rules.

What to check:
  --since <cursor>       also walk the feed from this cursor to the end; "start" for all of it
  --as-of <instant>      also check the archive of this snapshot, YYYY-MM-DDTHH:MM:SSZ (repeatable;
                         a date alone is its midnight UTC)
  --feed <feed_id>       only this feed of the discovery document
  --min-items <n>        fail when fewer than n items of a feed were checked (an empty feed passes)
  --state <file>         the log heads and signing keys recorded on earlier runs: each feed's log must
                         extend the heads, and discovery must list the same keys under their ids.
                         Created when missing, updated when a feed passes. Keep it between runs
  --profile <file>       an extra profile.json (repeatable)

Who publishes it:
  --party <party-id>     fail unless discovery names this publisher party
  --network <name>       fail unless discovery names this network (mainnet, devnet, ...)
  --cns <name>           start from this CNS name; discovery must name the entry's owner
  --scan-url <url>       with --cns: the Scan API to read the entry from

On Canton:
  --ledger               also check the feed's head on Canton, reading as the publisher or an observer
  --disclosure           with --ledger: check as any party, by explicit disclosure (a transaction)

Limits:
  --timeout <seconds>    end the whole run after this long; nothing is recorded then
  --max-pages <n>        feed pages per walk (default 1000)
  --max-log-pages <n>    log pages per feed (default 1000)

Output:
  --json                 print the report as JSON
  --verbose              list passed checks too
  -h, --help             print this

${FEED_TOKEN_HELP}

--ledger reads these environment variables:
${LEDGER_ENV_HELP}

Exit codes:
  0  every check passed
  1  a check failed, or the run ended at --timeout. "reachable": false in the JSON report means the
     host did not answer every request: an outage, not necessarily an invalid feed
  2  a usage error, or --state could not be written (the report is printed first)

Examples:
  cadf validate https://feed.example.com
  cadf validate https://feed.example.com --since start --state heads.json --json

Reference: ${DOCS_URL}/cli.md`;

async function run(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
  const { values, positionals } = parseOptions(argv, VALIDATE_OPTIONS);
  const source = feedSourceOf("validate", positionals, values);
  const asOfs = values["as-of"]?.map((text) => instantOf("--as-of", text));
  const maxPages = countOf("--max-pages", values["max-pages"]);
  const maxLogPages = countOf("--max-log-pages", values["max-log-pages"]);
  const minItems = countOf("--min-items", values["min-items"]);
  const ledger = ledgerOf(values, env);
  const profiles = profilesOf(values.profile);
  const expect = expectedOf(values);
  const recorded = values.state === undefined ? undefined : readState(values.state);
  // Last, so that the time a run has starts with the run.
  const signal = timeoutOf(values.timeout);
  const options: ValidateOptions = {
    ...source,
    ...feedFetchOf(source, env),
    ...(ledger ? { ledger } : {}),
    ...(profiles ? { profiles } : {}),
    ...(expect ? { expect } : {}),
    ...(recorded ? { recordedHeads: recorded.heads, recordedKeys: recorded.keys } : {}),
    ...(values.since !== undefined ? { since: values.since } : {}),
    ...(asOfs ? { asOfs } : {}),
    ...(values.feed !== undefined ? { feedId: values.feed } : {}),
    ...(maxPages !== undefined ? { maxPages } : {}),
    ...(maxLogPages !== undefined ? { maxLogPages } : {}),
    ...(values.verbose ? { verbose: true } : {}),
    ...(signal ? { signal } : {}),
  };

  let report: ValidationReport;
  try {
    report = await validateFeed(options);
  } catch (e) {
    if (!signal?.aborted) throw e;
    out.stderr(
      `not finished after ${values.timeout} second(s) (--timeout): no result, and nothing was recorded\n`,
    );
    return 1;
  }
  if (minItems !== undefined) requireItems(report, minItems);
  out.stdout(
    values.json
      ? `${JSON.stringify(report, null, 2)}\n`
      : `cadf ${installedVersion()}, CADF specification ${SPEC_VERSION}\n${formatReport(report)}\n`,
  );
  if (values.state !== undefined) {
    try {
      const state = { heads: report.heads, keys: report.keys ?? [] };
      await replaceFile(values.state, `${JSON.stringify(state, null, 2)}\n`);
    } catch (e) {
      out.stderr(`--state ${values.state} could not be written: ${errorText(e)}\n`);
      return 2;
    }
  }
  return report.ok ? 0 : 1;
}

/** Fails the report for each feed with fewer items than `--min-items`: an empty feed passes otherwise. */
function requireItems(report: ValidationReport, min: number): void {
  for (const { feed_id, items } of report.coverage ?? []) {
    if (items >= min) continue;
    report.ok = false;
    report.counts["feed.paging"].fail++;
    report.findings.push({
      status: "fail",
      check: "feed.paging",
      subject: feed_id,
      message: `${items} item(s) checked, fewer than --min-items ${min}`,
    });
  }
}

/** What `--state` keeps between runs. */
interface RecordedState {
  readonly heads: RecordedHead[];
  readonly keys: RecordedKey[];
}

/**
 * The `--state` file: `{ "heads": [...], "keys": [...] }`, without `keys` when
 * an earlier version wrote it. A missing file is an empty state.
 */
function readState(file: string): RecordedState {
  if (!existsSync(file)) return { heads: [], keys: [] };
  const text = readOptionFile("--state", file);
  let state: unknown;
  try {
    state = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--state ${file} is not JSON: ${errorText(e)}`);
  }
  // It has heads too, and writing ours over it would lose everything else in it.
  if (isRecord(state) && "store" in state)
    throw new UsageError(`--state ${file} is the state of cadf export: give validate its own file`);
  const heads = isRecord(state) ? state.heads : undefined;
  if (!Array.isArray(heads) || !heads.every(isRecordedHead))
    throw new UsageError(
      `--state ${file} is not { "heads": [{ feed_id, size, root, contract_id, seen_at }] }`,
    );
  const keys = isRecord(state) && state.keys !== undefined ? state.keys : [];
  if (!Array.isArray(keys) || !keys.every(isRecordedKey))
    throw new UsageError(`--state ${file}: keys is not [{ feed_id, key_id, alg, public_key }]`);
  return { heads, keys };
}

function isRecordedHead(h: unknown): h is RecordedHead {
  return (
    isRecord(h) &&
    ["feed_id", "size", "root", "contract_id", "seen_at"].every((k) => typeof h[k] === "string")
  );
}

export const validateCommand: Command = {
  name: "validate",
  summary: "check a served feed against the specification",
  help: HELP,
  run,
};
