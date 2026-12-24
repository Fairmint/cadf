/**
 * Profile rules (SPEC.md section 11). A profile's vocabulary (which keys,
 * units, kinds and dimensions) applies to its own keys only; an item with a
 * DNS-prefixed extension key (section 3.2) is outside every vocabulary. A
 * profile's disclosure rules apply to every item that names the profile,
 * extension items included: in a public aggregate profile no item ever
 * identifies a company, register, holder or position.
 */

import { parseStrictJson } from "../core/canonical-json.js";
import { type Asset, type CadfItem, isExtensionKey, metricNamespace } from "../core/types.js";
import { validateDocument } from "./schemas.js";
import { PROFILES } from "./spec.generated.js";

export interface ProfileMetric {
  key: string;
  unit: string;
  kind: "point" | "flow";
  /** The dimensions every item has and, for each, its allowed values; an empty list allows any. */
  dimensions?: Record<string, string[]>;
  description: string;
  sunset?: string;
}

export interface ProfileDefinition {
  profile: string;
  version: string;
  status: "placeholder" | "draft" | "stable" | "deprecated";
  /** `public_aggregate` adds disclosure rules (SPEC.md 11); `general` adds none. */
  kind: "public_aggregate" | "general";
  /** The class every item's asset has; any when absent. */
  asset_class?: string;
  metrics: ProfileMetric[];
}

/** `<profile>/<version>`, as items write it. */
export function profileRef(p: Pick<ProfileDefinition, "profile" | "version">): string {
  return `${p.profile}/${p.version}`;
}

/** Parses and schema-checks one `profile.json`. Throws with the schema errors. */
export function parseProfile(text: string): ProfileDefinition {
  // A profile is a CADF document: no duplicate members, no JSON numbers.
  const value: unknown = parseStrictJson(text);
  const errors = validateDocument("profile", value);
  if (errors.length > 0) {
    throw new Error(`invalid profile: ${errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  }
  const profile = value as ProfileDefinition;
  const foreign = profile.metrics.filter((m) => metricNamespace(m.key) !== profile.profile);
  if (foreign.length > 0) {
    throw new Error(
      `invalid profile: ${foreign.map((m) => m.key).join(", ")} not under ${profile.profile}/ (extension keys live outside profiles)`,
    );
  }
  return profile;
}

/**
 * Every `spec/profiles/<name>/profile.json` shipped with this package, by
 * `<profile>/<version>`, from the embedded copy (bundled code reads no files).
 */
export function bundledProfiles(): Map<string, ProfileDefinition> {
  const out = new Map<string, ProfileDefinition>();
  for (const value of Object.values(PROFILES)) {
    const p = parseProfile(JSON.stringify(value));
    out.set(profileRef(p), p);
  }
  return out;
}

/**
 * Dimension names that may identify a single company, register, holder or
 * position. Only a hint: a public aggregate feed's extension metric that uses
 * one gets a warning, since a name cannot tell what its values disclose.
 */
const ENTITY_DIMENSIONS: ReadonlyArray<[RegExp, string]> = [
  [/(^|[_.-])(company|companies|issuer|issuers|corp|corporation)([_.-]|$)/, "a company"],
  [/(^|[_.-])(register|registers|cap_table|captable|registry_entry)([_.-]|$)/, "a register"],
  [
    /(^|[_.-])(holder|holders|investor|investors|stakeholder|shareholder|owner)([_.-]|$)/,
    "a holder",
  ],
  [
    /(^|[_.-])(position|positions|account|wallet|party|contributor)([_.-]|$)/,
    "a position or contributor",
  ],
];

/** Asset id schemes that name one security, and so one company. */
const SINGLE_SECURITY_SCHEMES = new Set(["isin", "cusip", "cip0056-instrument"]);

/** SPEC 3.4: how an id of a standard scheme is written, checked by shape only. */
const ASSET_ID_SHAPES: ReadonlyMap<string, readonly [RegExp, string]> = new Map([
  ["isin", [/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/, "an ISIN (12 characters, upper case)"]],
  ["cusip", [/^[A-Z0-9*@#]{8}[0-9]$/, "a CUSIP (9 characters, upper case)"]],
]);

/** A warning, not an error: SPEC 3.4 says SHOULD, and the schema accepts any string. */
function assetIdWarnings(item: Pick<ProfileSubject, "asset">): string[] {
  const { asset } = item;
  const shape = asset && ASSET_ID_SHAPES.get(asset.id_scheme);
  return !shape || shape[0].test(asset.id) ? [] : [`asset id ${asset.id} is not ${shape[1]}`];
}

export interface ProfileCheck {
  /** False when the item's profile is not known to the validator. */
  known: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * What the profile rules read of an item, or of the methodology entry that
 * will produce it. The members an entry cannot have yet are optional, and
 * their rules are skipped without them.
 */
export interface ProfileSubject {
  profile?: string;
  asset?: Asset;
  metric: string;
  unit: string;
  dimensions: Record<string, string>;
  aggregation?: string;
  /** What is wrong with the subject's kind for a key the profile declares as `declared`, or null. */
  kindError(declared: "point" | "flow"): string | null;
  as_of?: string;
  suppression?: string;
}

/** The profile rules (SPEC.md section 11) on one item. */
export function checkItemProfile(
  item: CadfItem,
  profiles: ReadonlyMap<string, ProfileDefinition>,
): ProfileCheck {
  const flow = item.period_start !== undefined || item.period_end !== undefined;
  return checkProfileSubject(
    {
      ...(item.profile === undefined ? {} : { profile: item.profile }),
      asset: item.asset,
      metric: item.metric,
      unit: item.unit,
      dimensions: item.dimensions,
      ...(item.privacy?.aggregation === undefined ? {} : { aggregation: item.privacy.aggregation }),
      kindError: (declared) => {
        if (declared === "flow" && !flow)
          return `${item.metric} is a flow and needs period_start and period_end`;
        if (declared === "point" && flow)
          return `${item.metric} is a point and must not carry a period`;
        return null;
      },
      as_of: item.as_of,
      suppression: item.privacy?.suppression ?? "",
    },
    profiles,
  );
}

/** The profile rules on anything with the members they read (`ProfileSubject`). */
export function checkProfileSubject(
  item: ProfileSubject,
  profiles: ReadonlyMap<string, ProfileDefinition>,
): ProfileCheck {
  const errors: string[] = [];
  const warnings = assetIdWarnings(item);
  if (item.profile === undefined) {
    if (!isExtensionKey(item.metric))
      errors.push(`metric ${item.metric} is a profile key, and the item names no profile`);
    return { known: true, errors, warnings };
  }
  const profile = profiles.get(item.profile);
  if (!profile) {
    return {
      known: false,
      errors,
      warnings: [
        `profile ${item.profile} is not known to this validator; its rules were not checked`,
        ...warnings,
      ],
    };
  }
  const ref = profileRef(profile);
  const aggregate = profile.kind === "public_aggregate";

  if (
    item.asset &&
    profile.asset_class !== undefined &&
    item.asset.asset_class !== profile.asset_class
  ) {
    errors.push(
      `asset_class ${item.asset.asset_class} is not the profile's ${profile.asset_class}`,
    );
  }

  // Vocabulary: a profile key must be one the profile declares, with its unit,
  // kind and dimensions. An extension key is outside the vocabulary: its
  // namespace owner and the publisher's methodology define it.
  const prefix = metricNamespace(item.metric);
  const extension = isExtensionKey(item.metric);
  const declared = extension ? undefined : profile.metrics.find((m) => m.key === item.metric);
  let allowedDims: Record<string, string[]> = {};
  if (!extension) {
    if (prefix !== profile.profile) {
      errors.push(
        `metric ${item.metric}: ${prefix} is neither profile ${profile.profile} nor a DNS name; an extension key needs a DNS-name prefix such as example.com/`,
      );
    } else if (!declared) {
      errors.push(`metric ${item.metric} is not a key of profile ${ref}`);
    }
  }
  if (declared) {
    allowedDims = declared.dimensions ?? {};
    for (const k of Object.keys(allowedDims)) {
      if (item.dimensions[k] === undefined) {
        errors.push(`${item.metric} needs dimension ${k} (profile ${ref})`);
      }
    }
    if (item.unit !== declared.unit) {
      errors.push(`unit ${item.unit} is not the profile's ${declared.unit} for ${item.metric}`);
    }
    const kindError = item.kindError(declared.kind);
    if (kindError !== null) errors.push(kindError);
    if (declared.sunset !== undefined && (item.as_of?.slice(0, 10) ?? "") > declared.sunset) {
      warnings.push(`${item.metric} was sunset on ${declared.sunset}`);
    }
  }

  // Disclosure: applies to every item, profile key or extension key.
  for (const [k, v] of Object.entries(item.dimensions)) {
    const entity = ENTITY_DIMENSIONS.find(([re]) => re.test(k));
    if (aggregate && extension && entity)
      warnings.push(
        `dimension '${k}' may identify ${entity[1]}; profile ${ref} publishes aggregates only`,
      );
    // Own properties only: a feed-controlled name such as `constructor` must not
    // resolve through Object.prototype.
    const allowed = Object.hasOwn(allowedDims, k) ? allowedDims[k] : undefined;
    if (declared && !allowed) {
      errors.push(`dimension '${k}' is not declared by profile ${ref} for ${item.metric}`);
    } else if (allowed && allowed.length > 0 && !allowed.includes(v)) {
      errors.push(`dimension ${k}=${v} is not an allowed value (${allowed.join(", ")})`);
    }
  }

  if (aggregate) {
    // SPEC 11: a public aggregate requires `publisher` aggregation. profile.json
    // has no field for the level, so the kind implies it.
    if (item.aggregation !== "publisher") {
      errors.push(
        `company-level item: aggregation '${item.aggregation ?? "(none)"}' is not the publisher level that profile ${ref} requires`,
      );
    }
    if (item.asset && SINGLE_SECURITY_SCHEMES.has(item.asset.id_scheme)) {
      errors.push(
        `company-level item: asset ${item.asset.id_scheme}:${item.asset.id} names a single security; profile ${ref} publishes aggregates only`,
      );
    }
    if (item.suppression?.trim() === "") {
      errors.push(`profile ${ref} requires a release rule in privacy.suppression`);
    }
  }
  return { known: true, errors, warnings };
}
