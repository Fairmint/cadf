import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize, parseStrictJson } from "../core/canonical-json.js";
import { isExtensionKey } from "../core/types.js";
import { decCmp } from "../rules/decimal.js";
import { methodologyDocumentErrors } from "../validate/checks.js";
import { bundledProfiles } from "../validate/profiles.js";
import { parseDocument } from "../validate/schemas.js";
import type { Methodology, SnapshotKey } from "./types.js";

/** SHA-256 (lowercase hex) of the methodology's RFC 8785 canonical JSON. */
export function methodologyHash(methodology: Methodology): string {
  return sha256Hex(utf8(canonicalize(methodology)));
}

export class MethodologyError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid methodology: ${problems.join("; ")}`);
    this.name = "MethodologyError";
  }
}

/** Schema and cross-field checks. Returns the problems found (empty when valid). */
export function checkMethodology(value: unknown): string[] {
  return methodologyOf(value).problems;
}

function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The flow rules (SPEC.md 4.4, 10) in words, read from the unparsed document:
 * the schema refuses the same entries, in terms a person has to decode.
 */
function flowRuleProblems(value: unknown): string[] {
  const metrics = isObject(value) && Array.isArray(value.metrics) ? value.metrics : [];
  const problems: string[] = [];
  for (const metric of metrics) {
    if (!isObject(metric) || metric.kind !== "flow") continue;
    const key = String(metric.key);
    if (metric.series_start === undefined) problems.push(`${key}: a flow needs series_start`);
    const rule = isObject(metric.rule) ? metric.rule : {};
    for (const part of ["never_decrease", "large_change_holdout", "max_share"] as const) {
      const off = part === "never_decrease" ? false : null;
      if (rule[part] !== undefined && rule[part] !== off) {
        problems.push(`${key}: ${part} is defined on points and must be off on a flow`);
      }
    }
  }
  return problems;
}

function methodologyOf(value: unknown): { methodology: Methodology | null; problems: string[] } {
  const parsed = parseDocument("methodology", value);
  if (!parsed.ok)
    return {
      methodology: null,
      problems: [...flowRuleProblems(value), ...parsed.problems.map((p) => `schema: ${p}`)],
    };
  const m = parsed.value;
  const problems = methodologyDocumentErrors(m);
  const metricKeys = new Set(m.metrics.map((x) => x.key));
  const profiles = bundledProfiles();
  for (const metric of m.metrics) {
    const declared = isExtensionKey(metric.key)
      ? undefined
      : profiles.get(metric.profile)?.metrics.find((x) => x.key === metric.key);
    if (declared && declared.kind !== metric.kind) {
      problems.push(
        `${metric.key}: kind ${metric.kind} is not the profile's ${declared.kind} (${metric.profile})`,
      );
    }
    if (declared && declared.unit !== metric.unit) {
      problems.push(
        `${metric.key}: unit ${metric.unit} is not the profile's ${declared.unit} (${metric.profile})`,
      );
    }
    const holdout = metric.rule.large_change_holdout;
    if (holdout) {
      if (holdout.threshold_by !== null && !metricKeys.has(holdout.threshold_by)) {
        problems.push(`${metric.key}: threshold_by names unknown metric ${holdout.threshold_by}`);
      } else if (holdout.threshold_by !== null) {
        // The publisher looks the selecting value up by series key, so the
        // named metric must be one series: listed once, with no dimensions.
        const named = m.metrics.filter((x) => x.key === holdout.threshold_by);
        if (named.length !== 1 || Object.keys(named[0]?.dimensions ?? {}).length > 0) {
          problems.push(
            `${metric.key}: threshold_by must name a metric listed once with no dimensions`,
          );
        } else if (named[0]?.kind !== "point") {
          problems.push(`${metric.key}: threshold_by names the flow ${holdout.threshold_by}`);
        }
      }
      if (holdout.steps[0]?.at_least !== "0") {
        problems.push(`${metric.key}: the first holdout step must start at 0`);
      }
      for (let i = 1; i < holdout.steps.length; i++) {
        const prev = holdout.steps[i - 1];
        const cur = holdout.steps[i];
        if (prev && cur && decCmp(cur.at_least, prev.at_least) <= 0) {
          problems.push(`${metric.key}: holdout steps must ascend by at_least`);
        }
      }
    }
  }
  return { methodology: m, problems };
}

/** Parses methodology JSON text strictly (no numbers, no duplicate members) and checks it. */
export function parseMethodology(text: string): Methodology {
  const { methodology, problems } = methodologyOf(parseStrictJson(text));
  if (methodology === null || problems.length > 0) throw new MethodologyError(problems);
  return methodology;
}

/**
 * Ledger command id of a snapshot's declaration: stable for a feed, date and
 * revision, so a retried anchor step can never create a second declaration.
 */
export function declarationCommandId(key: SnapshotKey): string {
  return `cadf-${key.feed_id}-${key.date}-r${key.revision}`;
}
