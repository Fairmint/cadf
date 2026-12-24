/**
 * `cadf check`: checks a methodology file, and optionally the sources that
 * compute it and the version it replaces, before anything is published under
 * it. Items are anchored and cannot be changed, so these mistakes are cheap
 * only here. It reads files and computes no value.
 */
import { readFileSync } from "node:fs";
import type { Env } from "../cli-env.js";
import { canonicalize, parseStrictJson } from "../core/canonical-json.js";
import { isoSeconds } from "../internal/time.js";
import { errorText } from "../internal/util.js";
import {
  checkMethodology,
  checkMethodologyProfiles,
  methodologyHash,
  parseMethodology,
} from "../publisher/methodology.js";
import type { Methodology, MethodologyMetric, MetricSourceRegistry } from "../publisher/types.js";
import { seriesKey } from "../rules/engine.js";
import { SERVICE_ENV } from "../service/config.js";
import { feedsProblems, problemText, readFeedsFile } from "../service/feeds-config.js";
import { nodeFiles } from "../service/files.js";
import {
  loadModule,
  type SourcesModule,
  sourceProblems,
  sourcesOf,
} from "../service/sources-module.js";
import { profilesWith } from "../service/start-checks.js";
import { endsWithin } from "../service/sweeper.js";
import type { ProfileDefinition } from "../validate/profiles.js";
import { type CliOutput, type Command, UsageError } from "./command.js";
import { parseOptions } from "./options.js";

/** What `cadf check` found. Errors make items fail or stop the service; warnings are for a person. */
export interface CheckReport {
  ok: boolean;
  methodology: { name: string; feed_id: string; sha256: string; series: string[] } | null;
  errors: string[];
  warnings: string[];
}

/** What `cadf check --feeds` found: a report for each feed, and the errors of the file itself. */
export interface FeedsReport {
  ok: boolean;
  feeds: Record<string, CheckReport>;
  errors: string[];
}

type Findings = Pick<CheckReport, "errors" | "warnings">;

function readText(what: string, file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    throw new UsageError(`${what} ${file} could not be read: ${errorText(e)}`);
  }
}

function profilesFor(files: readonly string[]): Map<string, ProfileDefinition> {
  try {
    return profilesWith(nodeFiles, files);
  } catch (e) {
    throw new UsageError(`--profile ${errorText(e)}`);
  }
}

/** What `read` gives, or null with the reason in `errors`: a file of one feed must not end the check of the others. */
function readOr<T>(errors: string[], read: () => T): T | null {
  try {
    return read();
  } catch (e) {
    errors.push(errorText(e));
    return null;
  }
}

function previousFrom(file: string): Methodology {
  try {
    return parseMethodology(readText("--previous", file));
  } catch (e) {
    throw new UsageError(`--previous ${file}: ${errorText(e)}`);
  }
}

/** The methodology in `text`, or null with the reasons in `errors`. */
function methodologyFrom(text: string, errors: string[]): Methodology | null {
  let value: unknown;
  try {
    value = parseStrictJson(text);
  } catch (e) {
    errors.push(`not strict JSON: ${errorText(e)}`);
    return null;
  }
  const problems = checkMethodology(value);
  errors.push(...problems);
  return problems.length === 0 ? (value as Methodology) : null;
}

/** How long `cadf check` waits for a sources module to close, which can hang after a failed factory. */
const CLOSE_WAIT_MS = 3000;

/** The sources modules of one check: each is opened once, however many feeds name it, as the service does. */
class CheckedModules {
  private readonly opened = new Map<
    object,
    { module: SourcesModule; registry: Promise<MetricSourceRegistry>; users: Findings[] }
  >();

  constructor(private readonly env: Env) {}

  async check(file: string, methodology: Methodology, findings: Findings): Promise<void> {
    try {
      const mod = await loadModule(file);
      let opened = this.opened.get(mod);
      if (!opened) {
        const module = sourcesOf(file, mod, this.env);
        opened = { module, registry: module.build(), users: [] };
        this.opened.set(mod, opened);
      }
      opened.users.push(findings);
      findings.errors.push(...sourceProblems(methodology, await opened.registry, file));
    } catch (e) {
      findings.errors.push(`the sources module does not load: ${errorText(e)}`);
    }
  }

  /** Closes them once nothing is left to check. The service only logs one that fails when it stops. */
  async close(): Promise<void> {
    await Promise.all(
      [...this.opened.values()].map(async ({ module, users }) => {
        const warn = (text: string) => {
          for (const { warnings } of users) warnings.push(text);
        };
        const closed = module.close().catch((e: unknown) => {
          warn(`the sources module does not close: ${errorText(e)}`);
        });
        if (!(await endsWithin(closed, CLOSE_WAIT_MS)))
          warn(`the sources module did not close within ${CLOSE_WAIT_MS / 1000} seconds`);
      }),
    );
  }
}

function compareSeries(
  before: MethodologyMetric,
  after: MethodologyMetric,
  now: string,
  { errors, warnings }: Findings,
): void {
  const series = seriesKey(after);
  for (const member of ["kind", "unit"] as const)
    if (before[member] !== after[member])
      errors.push(
        `${series}: ${member} changed from ${before[member]} to ${after[member]}; a series keeps both for good, so publish it under a new key`,
      );
  if (before.kind !== "flow" || after.kind !== "flow" || before.series_start === after.series_start)
    return;
  const change = `${series}: series_start changed from ${before.series_start} to ${after.series_start}`;
  // Before the series starts nothing can have been released.
  if ((before.series_start ?? "") < now)
    errors.push(`${change}; a flow that was released keeps its series_start`);
  else warnings.push(`${change}; that is allowed only while the flow was never released`);
}

/** The rules that hold between two versions of one feed's methodology (SPEC.md 3.3 and 10). */
export function compareMethodologies(
  previous: Methodology,
  next: Methodology,
  now: string,
): Findings {
  const findings: Findings = { errors: [], warnings: [] };
  const { errors, warnings } = findings;
  if (previous.feed_id !== next.feed_id) {
    errors.push(`feed_id is ${next.feed_id}, and the previous version is of ${previous.feed_id}`);
    return findings;
  }
  if (previous.name === next.name) {
    if (canonicalize(previous) !== canonicalize(next))
      errors.push(
        `the content changed and the name ${next.name} did not; give every version its own name`,
      );
    return findings;
  }
  const after = new Map(next.metrics.map((m) => [seriesKey(m), m]));
  for (const before of previous.metrics) {
    const same = after.get(seriesKey(before));
    if (same) compareSeries(before, same, now, findings);
    else warnings.push(`${seriesKey(before)} is no longer published`);
  }
  return findings;
}

function linesOf(file: string, report: CheckReport): string[] {
  const { methodology: m, errors, warnings } = report;
  return [
    ...(m
      ? [
          `${file}: methodology ${m.name} of feed ${m.feed_id}, sha256 ${m.sha256}`,
          ...m.series.map((s) => `  ${s}`),
        ]
      : [`${file}: not a methodology`]),
    ...errors.map((e) => `error: ${e}`),
    ...warnings.map((w) => `warning: ${w}`),
  ];
}

/** Writes the JSON document or the lines with the result, and returns the exit code. */
function print(
  report: CheckReport | FeedsReport,
  lines: readonly string[],
  json: boolean | undefined,
  out: CliOutput,
): number {
  const result = report.ok ? "RESULT: PASS" : "RESULT: FAIL";
  out.stdout(json ? `${JSON.stringify(report, null, 2)}\n` : `${[...lines, result].join("\n")}\n`);
  return report.ok ? 0 : 1;
}

interface CheckedWith {
  /** Null when they could not be read. */
  profiles: ReadonlyMap<string, ProfileDefinition> | null;
  previous: Methodology | null;
  sources: string | null;
  modules: CheckedModules;
}

/** Checks the text of one methodology, null when it could not be read; `findings` may hold problems of it already. */
async function checkText(
  text: string | null,
  { profiles, previous, sources, modules }: CheckedWith,
  findings: Findings = { errors: [], warnings: [] },
): Promise<{ report: CheckReport; methodology: Methodology | null }> {
  const methodology = text === null ? null : methodologyFrom(text, findings.errors);
  if (methodology) {
    const add = (more: Findings) => {
      findings.errors.push(...more.errors);
      findings.warnings.push(...more.warnings);
    };
    if (profiles) add(checkMethodologyProfiles(methodology, profiles));
    if (previous) add(compareMethodologies(previous, methodology, isoSeconds(new Date())));
    if (sources !== null) await modules.check(sources, methodology, findings);
  }
  const report = {
    ok: findings.errors.length === 0,
    methodology: methodology && {
      name: methodology.name,
      feed_id: methodology.feed_id,
      sha256: methodologyHash(methodology),
      series: methodology.metrics.map(seriesKey),
    },
    ...findings,
  };
  return { report, methodology };
}

/** Checks the feeds of the file `CADF_FEEDS` will name, or `only` one of them. */
async function checkFeeds(
  file: string,
  only: string | undefined,
  previous: Methodology | null,
  env: Env,
): Promise<{ report: FeedsReport; lines: string[] }> {
  let read: ReturnType<typeof readFeedsFile>;
  try {
    read = readFeedsFile(file, env);
  } catch (e) {
    throw new UsageError(`--feeds ${errorText(e)}`);
  }
  const { feeds, problems } = read;
  const known = [...feeds.keys()];
  if (only !== undefined && !known.includes(only))
    throw new UsageError(`${file} has no feed ${only}; it has ${known.join(", ")}`);
  const reports = new Map<string, CheckReport>();
  const methodologies = new Map<string, Methodology>();
  const modules = new CheckedModules(env);
  for (const [feedId, { methodologyFile, sourcesModule, profileFiles = [] }] of feeds) {
    if (only !== undefined && feedId !== only) continue;
    const errors = problems.filter((p) => p.feedId === feedId).map((p) => p.text);
    // One that the file does not name is a problem already.
    const read = (what: string, name: string) =>
      name === "" ? null : readOr(errors, () => readText(what, name));
    const text = read("the methodology", methodologyFile);
    const profiles = readOr(errors, () => profilesWith(nodeFiles, profileFiles));
    const sources = read("the sources module", sourcesModule) === null ? null : sourcesModule;
    const checked = await checkText(
      text,
      { profiles, previous, sources, modules },
      { errors, warnings: [] },
    );
    reports.set(feedId, checked.report);
    if (checked.methodology) methodologies.set(feedId, checked.methodology);
  }
  await modules.close();
  const errors = [
    // Each is a member that no feed can have, or an entry that is none.
    ...problems.filter((p) => p.feedId !== null && !reports.has(p.feedId) && only === undefined),
    ...feedsProblems(methodologies),
  ].map(problemText);
  const report: FeedsReport = {
    ok: errors.length === 0 && [...reports.values()].every((r) => r.ok),
    feeds: Object.fromEntries(reports),
    errors,
  };
  const lines = [
    ...[...reports].flatMap(([feedId, r]) => {
      const name = feeds.get(feedId)?.methodologyFile;
      // A methodology that was read names its feed itself.
      const known = name && r.methodology;
      return [...linesOf(known ? name : `feed ${feedId}${name ? `, ${name}` : ""}`, r), ""];
    }),
    ...errors.map((e) => `error: ${e}`),
  ];
  return { report, lines };
}

export const checkCommand: Command = {
  name: "check",
  summary: "check a methodology, its sources and its profile before publishing under it",
  help: `usage: cadf check <methodology.json> [options]
       cadf check --feeds <file> [--feed <feed_id>] [options]

Checks a methodology file as the publisher service would at its start, without starting it:
the schema and the rules between its members, and every series against its profile (key, unit,
kind, dimensions, asset class, disclosure rules). No value is computed.

  --sources <module>    also load the sources module and check that it computes every series.
                        This runs the module's code, and its factory with this environment
  --profile <file>      a profile the package does not ship (repeatable); without its file, a
                        series of such a profile is only warned about
  --previous <file>     the methodology version this one replaces: a new name for new content,
                        the same kind and unit for each series, the same series_start for a flow
  --feeds <file>        check every feed of the file that ${SERVICE_ENV.feeds} will name, each with its own
                        sources and profiles, and that they can be under one base URL. It reads no key
                        list (retired_keys) and no state directory, and does not compare the keys
                        of the feeds: a start can still refuse a key, a state_dir, or a methodology
                        name that items of another feed cite
  --feed <feed_id>      with --feeds: only this feed; required for --previous with --feeds
  --json                one JSON document: ok, methodology, errors, warnings. With --feeds: ok,
                        feeds (that document for each feed id) and errors

Exit codes:
  0  no errors (there can be warnings)
  1  errors. With --feeds, a file of one feed that cannot be read is an error of that feed
  2  not called as above, a file it needs could not be read, or a sources module never finishes

Example:
  cadf check methodology.json --sources sources.mjs --profile profile.json --previous live.json`,
  async run(argv, env, out) {
    const { values, positionals } = parseOptions(argv, {
      sources: { type: "string" },
      profile: { type: "string", multiple: true },
      previous: { type: "string" },
      feeds: { type: "string" },
      feed: { type: "string" },
      json: { type: "boolean" },
    });
    const { feeds, feed, json } = values;
    const [file, ...rest] = positionals;
    const previous = () => (values.previous === undefined ? null : previousFrom(values.previous));
    if (feeds !== undefined) {
      if (file !== undefined || values.sources !== undefined || values.profile !== undefined)
        throw new UsageError(
          "with --feeds, the file names the methodologies, sources and profiles",
        );
      if (values.previous !== undefined && feed === undefined)
        throw new UsageError("--previous is of one feed: name it with --feed");
      const { report, lines } = await checkFeeds(feeds, feed, previous(), env);
      return print(report, lines, json, out);
    }
    if (feed !== undefined) throw new UsageError("--feed needs --feeds <file>");
    if (file === undefined || rest.length > 0)
      throw new UsageError("cadf check takes one methodology file");
    const { sources = null } = values;
    const modules = new CheckedModules(env);
    const profiles = profilesFor(values.profile ?? []);
    const before = previous();
    const text = readText("the methodology", file);
    // Loading a module that is not there would count as an error of the publisher's.
    if (sources !== null) readText("--sources", sources);
    const { report } = await checkText(text, { profiles, previous: before, sources, modules });
    await modules.close();
    return print(report, linesOf(file, report), json, out);
  },
};
