/**
 * Fixed names of the protocol (SPEC.md): the discovery path, the start
 * cursor, and the declaration template with its released packages. Each is
 * written here once; the public entries re-export what users need.
 */

/** Where a publisher serves its discovery document, under its base URL (SPEC.md 9.1). */
export const DISCOVERY_PATH = "/.well-known/canton-asset-feed.json";

/** The cursor of a first poll: every item from the start of the feed. */
export const START_CURSOR = "start";

/** The declaration template, by package name (SPEC.md, "Reference contract"). */
export const DECLARATION_PACKAGE_NAME = "cadf-declaration";
export const DECLARATION_TEMPLATE = "Cadf.Declaration:CadfDeclaration";

/** Template id by package name: resolves to whichever vetted version of `cadf-declaration`. */
export const DECLARATION_TEMPLATE_BY_NAME = `#${DECLARATION_PACKAGE_NAME}:${DECLARATION_TEMPLATE}`;

/** True for the declaration's template id in package-id form: `<64 hex>:Cadf.Declaration:CadfDeclaration`. */
export function isDeclarationPackageTemplateId(id: string): boolean {
  return /^[0-9a-f]{64}:/.test(id) && id.slice(65) === DECLARATION_TEMPLATE;
}

/**
 * The released build of `cadf-declaration` (SPEC.md section 15). Its
 * `CadfDeclaration_Check` returns the declaration unchanged (`pure this`), so a
 * disclosure check may run through it. A list, so a future release is added
 * here when it is published: the publisher pins the last one.
 */
export const DECLARATION_RELEASES: ReadonlyArray<{
  readonly version: string;
  readonly packageId: string;
}> = [
  {
    version: "0.5.0",
    packageId: "2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090",
  },
];
