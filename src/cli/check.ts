/**
 * `cadf check`: checks a methodology file, and optionally the sources that
 * compute it and the version it replaces, before anything is published under
 * it. Items are anchored and cannot be changed, so these mistakes are cheap
 * only here. It reads files and computes no value.
 */
import { readFileSync } from "node:fs";
import type { Env } from "../cli-env.js";
import { canonicalize, parseStrictJson } from "../core/canonical-json.js";
import { errorText } from "../internal/util.js";
import {
  checkMethodology,
  checkMethodologyProfiles,
  methodologyHash,
  parseMethodology,
} from "../publisher/methodology.js";
import type { Methodology, MethodologyMetric } from "../publisher/types.js";
import { seriesKey } from "../rules/engine.js";
import { nodeFiles } from "../service/files.js";
import { importSources, type SourcesModule, sourceProblems } from "../service/sources-module.js";
import { profilesWith } from "../service/start-checks.js";
import type { ProfileDefinition } from "../validate/profiles.js";
import { type Command, UsageError } from "./command.js";
import { parseOptions } from "./options.js";

/** What `cadf check` found. Errors make items fail or stop the service; warnings are for a person. */
export interface CheckReport {
  ok: boolean;
  methodology: { name: string; feed_id: string; sha256: string; series: string[] } | null;
  errors: string[];
  warnings: string[];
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

async function checkSourcesModule(
  file: string,
  env: Env,
  methodology: Methodology,
  { errors, warnings }: Findings,
): Promise<void> {
  let module: SourcesModule | undefined;
  try {
    module = await importSources(file, env);
    errors.push(...sourceProblems(methodology, await module.build(), file));
  } catch (e) {
    errors.push(`the sources module does not load: ${errorText(e)}`);
  }
  // The service only logs this when it stops.
  await module?.close().catch((e: unknown) => {
    warnings.push(`the sources module does not close: ${errorText(e)}`);
  });
}

function compareSeries(
  before: MethodologyMetric,
  now: MethodologyMetric,
  today: string,
  { errors, warnings }: Findings,
): void {
  const series = seriesKey(now);
  for (const member of ["kind", "unit"] as const)
    if (before[member] !== now[member])
      errors.push(
        `${series}: ${member} changed from ${before[member]} to ${now[member]}; a series keeps both for good, so publish it under a new key`,
      );
  if (before.kind !== "flow" || now.kind !== "flow" || before.series_start === now.series_start)
    return;
  const change = `${series}: series_start changed from ${before.series_start} to ${now.series_start}`;
  // Before its first day is over nothing can have been released.
  if ((before.series_start ?? "") < today)
    errors.push(`${change}; a flow that was released keeps its series_start`);
  else warnings.push(`${change}; that is allowed only while the flow was never released`);
}

/** The rules that hold between two versions of one feed's methodology (SPEC.md 3.3, 4.4 and 10). */
export function compareMethodologies(
  previous: Methodology,
  next: Methodology,
  today: string,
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
  const now = new Map(next.metrics.map((m) => [seriesKey(m), m]));
  for (const before of previous.metrics) {
    const same = now.get(seriesKey(before));
    if (same) compareSeries(before, same, today, findings);
    else warnings.push(`${seriesKey(before)} is no longer published`);
  }
  return findings;
}

function textOf(file: string, report: CheckReport): string {
  const { methodology: m, errors, warnings } = report;
  const lines = [
    ...(m
      ? [
          `${file}: methodology ${m.name} of feed ${m.feed_id}, sha256 ${m.sha256}`,
          ...m.series.map((s) => `  ${s}`),
        ]
      : [`${file}: not a methodology`]),
    ...errors.map((e) => `error: ${e}`),
    ...warnings.map((w) => `warning: ${w}`),
    errors.length === 0 ? "RESULT: PASS" : "RESULT: FAIL",
  ];
  return `${lines.join("\n")}\n`;
}

export const checkCommand: Command = {
  name: "check",
  summary: "check a methodology, its sources and its profile before publishing under it",
  help: `usage: cadf check <methodology.json> [options]

Checks a methodology file as the publisher service would at its start, without starting it:
the schema and the rules between its members, and every series against its profile (key, unit,
kind, dimensions, asset class, disclosure rules). No value is computed.

  --sources <module>    also load the sources module and check that it computes every series.
                        This runs the module's code, and its factory with this environment
  --profile <file>      a profile the package does not ship (repeatable); without its file, a
                        series of such a profile is only warned about
  --previous <file>     the methodology version this one replaces: a new name for new content,
                        the same kind and unit for each series, the same series_start for a flow
  --json                one JSON document: ok, methodology, errors, warnings

Exit codes:
  0  no errors (there can be warnings)
  1  errors
  2  not called as above, a file it needs could not be read, or the sources module never finishes

Example:
  cadf check methodology.json --sources sources.mjs --profile profile.json --previous live.json`,
  async run(argv, env, out) {
    const { values, positionals } = parseOptions(argv, {
      sources: { type: "string" },
      profile: { type: "string", multiple: true },
      previous: { type: "string" },
      json: { type: "boolean" },
    });
    const [file, ...rest] = positionals;
    if (file === undefined || rest.length > 0)
      throw new UsageError("cadf check takes one methodology file");
    const text = readText("the methodology", file);
    const profiles = profilesFor(values.profile ?? []);
    const previous = values.previous === undefined ? null : previousFrom(values.previous);
    // Loading a module that is not there would count as an error of the publisher's.
    if (values.sources !== undefined) readText("--sources", values.sources);

    const findings: Findings = { errors: [], warnings: [] };
    const methodology = methodologyFrom(text, findings.errors);
    if (methodology) {
      const add = (more: Findings) => {
        findings.errors.push(...more.errors);
        findings.warnings.push(...more.warnings);
      };
      add(checkMethodologyProfiles(methodology, profiles));
      if (previous)
        add(compareMethodologies(previous, methodology, new Date().toISOString().slice(0, 10)));
      if (values.sources !== undefined)
        await checkSourcesModule(values.sources, env, methodology, findings);
    }
    const report: CheckReport = {
      ok: findings.errors.length === 0,
      methodology: methodology && {
        name: methodology.name,
        feed_id: methodology.feed_id,
        sha256: methodologyHash(methodology),
        series: methodology.metrics.map(seriesKey),
      },
      ...findings,
    };
    out.stdout(values.json ? `${JSON.stringify(report, null, 2)}\n` : textOf(file, report));
    return report.ok ? 0 : 1;
  },
};
