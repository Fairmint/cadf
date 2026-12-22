import { readFileSync } from "node:fs";
import { isRecord } from "../internal/util.js";
import { PACKAGE_VERSION } from "../internal/version.js";

/**
 * The installed package's version, from the package.json beside `dist/` (npm
 * always packs it): a release may set it there only. The constant answers for
 * a copy without one.
 */
export function installedVersion(): string {
  try {
    const url = new URL("../../package.json", import.meta.url);
    const pkg: unknown = JSON.parse(readFileSync(url, "utf8"));
    if (isRecord(pkg) && pkg.name === "@fairmint/cadf" && typeof pkg.version === "string")
      return pkg.version;
  } catch {}
  return PACKAGE_VERSION;
}
