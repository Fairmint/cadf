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
 * Released builds of `cadf-declaration`, oldest first. `checkChoice` marks
 * the releases whose `CadfDeclaration_Check` is known to return the
 * declaration unchanged (`pure this`, SPEC.md section 15), so a disclosure
 * check may run through them; `changeObservers` those with
 * `CadfDeclaration_ChangeObservers` and a consuming `CadfDeclaration_Extend`
 * (0.5.0 on). Add a release here when it is published: the publisher pins the
 * last one.
 */
export const DECLARATION_RELEASES: ReadonlyArray<{
  readonly version: string;
  readonly packageId: string;
  readonly checkChoice: boolean;
  readonly changeObservers: boolean;
}> = [
  {
    version: "0.1.0",
    packageId: "16750394bbcc829841e803e96156207cd971c59e616799de43adc70ce7f0789d",
    checkChoice: false,
    changeObservers: false,
  },
  {
    version: "0.2.0",
    packageId: "f574e2f3fcdbc847da4029cfca87423aa1b356baaa8ea7fe9c74120c21d81d85",
    checkChoice: true,
    changeObservers: false,
  },
  {
    version: "0.3.0",
    packageId: "61d7b2fca74e28cdd2c59f4c6c241cd97600e1070d5368d44a279506a991a4b7",
    // Its check also returns `pure this`, but 0.4.0 superseded it before any
    // participant vetted it, so a disclosure check never runs through it.
    checkChoice: false,
    changeObservers: false,
  },
  {
    version: "0.4.0",
    packageId: "b35b75fbbb6c24ca9ba3cf04d38ec24e81ef480ea1683165521f1565a75aa32a",
    checkChoice: true,
    changeObservers: false,
  },
  {
    version: "0.5.0",
    packageId: "2c451fa925ecebb20bae91c53b695fe5445218ddf38a806dfa84b57605ee3090",
    checkChoice: true,
    changeObservers: true,
  },
];
