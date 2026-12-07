/**
 * The released `cadf-declaration` packages the validator knows, built from
 * the one release list in `src/internal/protocol.ts`.
 */
import {
  DECLARATION_PACKAGE_NAME,
  DECLARATION_RELEASES,
  DECLARATION_TEMPLATE,
} from "../internal/protocol.js";

/** Released builds of the declaration template (SPEC.md, "Reference contract"), oldest first. */
export const KNOWN_DECLARATION_PACKAGES: ReadonlyArray<{
  version: string;
  package_name: string;
  template: string;
  package_id: string;
}> = DECLARATION_RELEASES.map((r) => ({
  version: r.version,
  package_name: DECLARATION_PACKAGE_NAME,
  template: DECLARATION_TEMPLATE,
  package_id: r.packageId,
}));

/** The choice a party that is not a stakeholder exercises to check a declaration (0.2.0 and later). */
export const CADF_CHECK_CHOICE = "CadfDeclaration_Check";

/**
 * Released versions whose `CadfDeclaration_Check` returns the declaration
 * unchanged, oldest first. A disclosure check exercises the choice through
 * one of these, pinned by package id: by package name alone, the
 * participants would run whichever vetted `cadf-declaration` they prefer,
 * and a later or custom upgrade's check could return other fields. Under
 * smart contract upgrades a declaration created under any
 * upgrade-compatible version (0.1.0 included) is exercised through the
 * pinned package.
 */
export const CADF_CHECK_PACKAGES: ReadonlyArray<{ version: string; package_id: string }> =
  DECLARATION_RELEASES.filter((r) => r.checkChoice).map((r) => ({
    version: r.version,
    package_id: r.packageId,
  }));

/** The template id a check exercises through: `<package id>:Cadf.Declaration:CadfDeclaration`. */
export function cadfCheckTemplateId(packageId: string): string {
  return `${packageId}:${DECLARATION_TEMPLATE}`;
}

/** The package a check runs by default: the newest entry of `CADF_CHECK_PACKAGES`. */
export const CADF_CHECK_PACKAGE_ID: string = (() => {
  const newest = CADF_CHECK_PACKAGES[CADF_CHECK_PACKAGES.length - 1];
  if (newest === undefined) throw new Error("no released check-capable package");
  return newest.package_id;
})();
