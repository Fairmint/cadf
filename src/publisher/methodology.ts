import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize, parseStrictJson } from "../core/canonical-json.js";
import { decCmp } from "../rules/decimal.js";
import { ruleOf, seriesKey } from "../rules/engine.js";
import { methodologyDocumentErrors, methodologyRuleErrors } from "../validate/checks.js";
import {
  bundledProfiles,
  checkProfileSubject,
  type ProfileDefinition,
} from "../validate/profiles.js";
import { parseDocument, unknownMembers } from "../validate/schemas.js";
import type { CadfErrorCode } from "./errors.js";
import type { Methodology, SnapshotKey } from "./types.js";

/** SHA-256 (lowercase hex) of the methodology's RFC 8785 canonical JSON. */
export function methodologyHash(methodology: Methodology): string {
  return sha256Hex(utf8(canonicalize(methodology)));
}

/** A methodology that fails its schema or its rules; `problems` lists why. */
export class MethodologyError extends Error {
  readonly code: CadfErrorCode = "methodology_invalid";

  constructor(readonly problems: string[]) {
    super(`invalid methodology: ${problems.join("; ")}`);
    this.name = "MethodologyError";
  }
}

/** Schema and cross-field checks. Returns the problems found (empty when valid). */
export function checkMethodology(value: unknown): string[] {
  return methodologyOf(value).problems;
}

function methodologyOf(value: unknown): { methodology: Methodology | null; problems: string[] } {
  const parsed = parseDocument("methodology", value);
  if (!parsed.ok)
    return {
      methodology: null,
      // The entry rules in words first: the schema refuses the same entries in terms a person has to decode.
      problems: [...methodologyRuleErrors(value), ...parsed.problems.map((p) => `schema: ${p}`)],
    };
  const m = parsed.value;
  return {
    methodology: m,
    problems: [...unknownMemberErrors(m), ...methodologyDocumentErrors(m), ...holdoutErrors(m)],
  };
}

/**
 * Members the schema does not name. A reader ignores them, so a publisher's own
 * file must not have one: a rule with a typing error in it would not apply.
 */
export function unknownMemberErrors(m: unknown): string[] {
  return unknownMembers("methodology", m).map((path) => `${path} is not a member of a methodology`);
}

/** The holdout rules that only the publisher needs: a step is selected by one value, from ordered steps. */
export function holdoutErrors(m: Methodology): string[] {
  const problems: string[] = [];
  for (const metric of m.metrics) {
    const holdout = ruleOf(metric).large_change_holdout;
    if (holdout) {
      // The publisher looks the selecting value up by series key, so the
      // named metric must be one series: listed once, with no dimensions.
      // M3 (`methodologyRuleErrors`) refuses an unknown metric and a flow.
      const by = holdout.threshold_by;
      const named = by === undefined ? [] : m.metrics.filter((x) => x.key === by);
      if (named.length > 1 || Object.keys(named[0]?.dimensions ?? {}).length > 0) {
        problems.push(
          `${metric.key}: threshold_by must name a metric listed once with no dimensions`,
        );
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
  return problems;
}

/** What `checkMethodologyProfiles` found. */
export interface MethodologyProfileCheck {
  /** Each makes every item of its series fail validation. */
  errors: string[];
  /** Profiles that were not in `profiles`, so their rules were not checked. */
  warnings: string[];
}

/**
 * Checks each entry of a methodology against its profile's rules (SPEC.md
 * section 11), as the validator will check the items: the key, unit, kind,
 * dimensions and their values, the asset class, and, in a public aggregate
 * profile, the aggregation level, the asset's id scheme and dimensions that
 * name one company or holder. Items are immutable once anchored, so check a
 * new file before it is used.
 *
 * Apart from `checkMethodology` and `parseMethodology` on purpose: those read
 * files already published, which must stay readable (of these rules they check
 * the kind and unit only). `profiles` defaults to
 * the ones shipped with the package; add your own with `parseProfile`. A
 * profile it does not hold is a warning, never an error.
 */
export function checkMethodologyProfiles(
  methodology: Methodology,
  profiles: ReadonlyMap<string, ProfileDefinition> = bundledProfiles(),
): MethodologyProfileCheck {
  const errors: string[] = [];
  const warnings = new Set<string>();
  for (const metric of methodology.metrics) {
    const check = checkProfileSubject(
      {
        ...(metric.profile === undefined ? {} : { profile: metric.profile }),
        asset: metric.asset,
        metric: metric.key,
        unit: metric.unit,
        dimensions: metric.dimensions ?? {},
        ...(metric.aggregation === undefined ? {} : { aggregation: metric.aggregation }),
        kindError: (declared) =>
          metric.kind === declared
            ? null
            : `kind ${metric.kind} is not the profile's ${declared} for ${metric.key}`,
      },
      profiles,
    );
    if (!check.known) {
      warnings.add(`profile ${metric.profile} is not known here; its rules were not checked`);
    }
    errors.push(...check.errors.map((e) => `${seriesKey(metric)}: ${e}`));
  }
  return { errors, warnings: [...warnings] };
}

/** Parses methodology JSON text strictly (no numbers, no duplicate members) and checks it. */
export function parseMethodology(text: string): Methodology {
  const { methodology, problems } = methodologyOf(parseStrictJson(text));
  if (methodology === null || problems.length > 0) throw new MethodologyError(problems);
  return methodology;
}

/** Archive key, and published path, of a methodology version. */
export function archiveMethodologyKey(methodology: Pick<Methodology, "feed_id" | "name">): string {
  return `${methodology.feed_id}/methodology/${methodology.name}.json`;
}

/**
 * Ledger command id of a snapshot's declaration: stable for a feed, `as_of`
 * and revision, so a retried anchor step can never create a second declaration.
 */
export function declarationCommandId(key: SnapshotKey): string {
  return `cadf-${key.feed_id}-${key.as_of}-r${key.revision}`;
}
