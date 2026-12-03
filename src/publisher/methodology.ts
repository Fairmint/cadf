import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize, parseStrictJson } from "../core/canonical-json.js";
import { validateDocument } from "../validate/schemas.js";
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
  const problems = validateDocument("methodology", value).map((e) => `${e.path}: ${e.message}`);
  if (problems.length > 0) return problems;
  const m = value as Methodology;
  const keys = new Set<string>();
  for (const metric of m.metrics) {
    const dims = JSON.stringify(Object.entries(metric.dimensions).sort());
    const id = `${metric.key} ${dims}`;
    if (keys.has(id))
      problems.push(`metric ${metric.key} is listed twice with the same dimensions`);
    keys.add(id);
  }
  const metricKeys = new Set(m.metrics.map((x) => x.key));
  for (const metric of m.metrics) {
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
        }
      }
      if (holdout.steps[0]?.at_least !== "0") {
        problems.push(`${metric.key}: the first holdout step must start at 0`);
      }
      for (let i = 1; i < holdout.steps.length; i++) {
        const prev = holdout.steps[i - 1];
        const cur = holdout.steps[i];
        if (prev && cur && compareDecimal(cur.at_least, prev.at_least) <= 0) {
          problems.push(`${metric.key}: holdout steps must ascend by at_least`);
        }
      }
    }
  }
  return problems;
}

/** Parses methodology JSON text strictly (no numbers, no duplicate members) and checks it. */
export function parseMethodology(text: string): Methodology {
  const value = parseStrictJson(text);
  const problems = checkMethodology(value);
  if (problems.length > 0) throw new MethodologyError(problems);
  return value as unknown as Methodology;
}

/**
 * Ledger command id of a snapshot's declaration: stable for a feed, date and
 * revision, so a retried anchor step can never create a second declaration.
 */
export function declarationCommandId(key: SnapshotKey): string {
  return `cadf-${key.feed_id}-${key.date}-r${key.revision}`;
}

/** Compares two decimal strings numerically. */
export function compareDecimal(a: string, b: string): number {
  const parse = (s: string): [boolean, string, string] => {
    const neg = s.startsWith("-");
    const [i = "0", f = ""] = (neg ? s.slice(1) : s).split(".");
    return [neg, i.replace(/^0+(?=.)/, ""), f];
  };
  const [na, ia, fa] = parse(a);
  const [nb, ib, fb] = parse(b);
  const isZero = (i: string, f: string) => i === "0" && /^0*$/.test(f);
  const sa = isZero(ia, fa) ? 0 : na ? -1 : 1;
  const sb = isZero(ib, fb) ? 0 : nb ? -1 : 1;
  if (sa !== sb) return sa < sb ? -1 : 1;
  if (sa === 0) return 0;
  let mag: number;
  if (ia.length !== ib.length) mag = ia.length < ib.length ? -1 : 1;
  else {
    const len = Math.max(fa.length, fb.length);
    const x = ia + fa.padEnd(len, "0");
    const y = ib + fb.padEnd(len, "0");
    mag = x < y ? -1 : x > y ? 1 : 0;
  }
  return sa === 1 ? mag : -mag;
}
