/**
 * Fixed names of the protocol (SPEC.md), each written once here; the public
 * entries re-export what users need.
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
 * The released builds of `cadf-declaration` (SPEC.md section 15), oldest
 * first; `FEED_DECLARATION_PACKAGE_ID` says which one a feed uses. Disclosure checks run through these, so each
 * one's `CadfDeclaration_Check` must return the declaration unchanged
 * (`pure this`).
 */
export const DECLARATION_RELEASES: ReadonlyArray<{
  readonly version: string;
  readonly packageId: string;
}> = [
  {
    version: "0.6.0",
    packageId: "b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f",
  },
];

/**
 * The release a feed creates, advances and checks declarations under. A reader
 * accepts only the packages it knows, and an observer's participant needs this
 * one vetted, so it moves to a later release only after both have had time to
 * upgrade, not when that release is added above.
 */
export const FEED_DECLARATION_PACKAGE_ID = (
  DECLARATION_RELEASES[0] as (typeof DECLARATION_RELEASES)[number]
).packageId;
