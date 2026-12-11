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
 * Released builds of `cadf-declaration` the validator recognizes, oldest first
 * (SPEC.md section 15). 0.5.0 is the release publishers vet, create with and
 * pin; 0.1.0, 0.2.0 and 0.4.0 were vetted before it, and declarations created
 * under them are still on the ledger. (0.3.0 was never vetted, so no
 * declaration has its package id.) `checkChoice` marks the releases whose
 * `CadfDeclaration_Check` returns the declaration unchanged (`pure this`), so a
 * disclosure check may run through them; 0.1.0 has no check. Add a release
 * here when it is published: the publisher pins the last one.
 */
export const DECLARATION_RELEASES: ReadonlyArray<{
  readonly version: string;
  readonly packageId: string;
  readonly checkChoice: boolean;
}> = [
  {
    version: "0.1.0",
    packageId: "16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d",
    checkChoice: false,
  },
  {
    version: "0.2.0",
    packageId: "f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85",
    checkChoice: true,
  },
  {
    version: "0.4.0",
    packageId: "b35b75fbbb6c24ca9ba3cf04d38ec24e81ef480ea1683165521f1565a75aa32a",
    checkChoice: true,
  },
  {
    version: "0.5.0",
    packageId: "2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090",
    checkChoice: true,
  },
];
