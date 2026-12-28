/**
 * Forbidden dependencies. A publisher's database, cloud or SDK code never moves in
 * here: the canton anchor takes a structural ledger API, and the runtime takes
 * stores and sinks as interfaces.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceFiles, specifiers } from "./helpers/imports.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** What checks a transaction for a party's own key: the one module that imports the peers it needs. */
const SIGNER = join("canton", "prepared-transaction.ts");
const SIGNER_PEERS =
  /^(@fairmint\/canton-protocol\/(topology|transaction)|@canton-network\/core-ledger-proto)$/;

describe("imports", () => {
  const files = sourceFiles(SRC);

  it("finds the package's modules", () => {
    const dirs = new Set(files.map((f) => relative(SRC, f).split(sep)[0]));
    for (const d of [
      "canton",
      "consumer",
      "core",
      "publisher",
      "rules",
      "runtime",
      "server",
      "testing",
      "validate",
      "internal",
    ]) {
      expect(dirs).toContain(d);
    }
  });

  it("import only node built-ins and relative files, core also @noble, and the party's signer its peers", () => {
    const outside = files.flatMap((f) =>
      specifiers(f)
        .filter((s) => !s.startsWith("node:") && !s.startsWith("./") && !s.startsWith("../"))
        .filter(
          (s) =>
            !(
              relative(SRC, f).startsWith(`core${sep}`) &&
              /^@noble\/(hashes|curves|post-quantum)\/[a-z0-9-]+\.js$/.test(s)
            ),
        )
        .filter((s) => !(relative(SRC, f) === SIGNER && SIGNER_PEERS.test(s)))
        .map((s) => `${relative(SRC, f)}: ${s}`),
    );
    expect(outside).toEqual([]);
  });

  /** The files `entry` reaches through relative imports, and the node built-ins they import. */
  const reach = (entry: string): { seen: Set<string>; builtins: string[] } => {
    const seen = new Set<string>();
    const builtins: string[] = [];
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const s of specifiers(file)) {
        if (s.startsWith("node:")) builtins.push(`${relative(SRC, file)}: ${s}`);
        else if (s.startsWith("./") || s.startsWith("../"))
          visit(resolve(dirname(file), s.replace(/\.js$/, ".ts")));
      }
    };
    visit(resolve(SRC, entry));
    return { seen, builtins };
  };

  it("the consumer, core and the test feed reach no node built-in, through any relative import", () => {
    for (const entry of ["consumer/index.ts", "core/index.ts", "testing/index.ts"]) {
      const { seen, builtins } = reach(entry);
      expect(seen.size).toBeGreaterThan(5);
      expect(builtins, entry).toEqual([]);
    }
  });

  it("declare only the @noble packages, pinned, and only optional peers", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([
      "@noble/curves",
      "@noble/hashes",
      "@noble/post-quantum",
    ]);
    for (const version of Object.values<string>(pkg.dependencies)) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    for (const field of ["optionalDependencies", "bundleDependencies", "bundledDependencies"]) {
      expect(Object.keys(pkg[field] ?? {}), field).toEqual([]);
    }
    // `@fairmint/cadf/daml-js` (generated, outside src/) uses the consumer's copies; npm installs
    // neither for a consumer that does not import it.
    // `externalPartyLedger` loads the other two when it is called.
    const peers = [
      "@canton-network/core-ledger-proto",
      "@daml/types",
      "@fairmint/canton-protocol",
      "@mojotech/json-type-validation",
    ];
    expect(Object.keys(pkg.peerDependencies ?? {}).sort()).toEqual(peers);
    for (const peer of peers) expect(pkg.peerDependenciesMeta?.[peer]?.optional, peer).toBe(true);
  });

  it("load the signer's peers only when they are asked for", () => {
    const statically = files.filter((f) =>
      /^(import|export) (?!type\b)[^;]*?from "\.\/prepared-transaction\.js"/ms.test(
        readFileSync(f, "utf8"),
      ),
    );
    expect(statically.map((f) => relative(SRC, f))).toEqual([]);
  });

  it("keep the canton anchor and the runtime apart from the validator", () => {
    const crossing = files
      .filter((f) => /^(canton|runtime)\W/.test(relative(SRC, f)))
      .flatMap((f) =>
        specifiers(f)
          .filter((s) => /(^|\/)(validate|cli)(\/|\.js$)/.test(s))
          .map((s) => `${relative(SRC, f)}: ${s}`),
      );
    expect(crossing).toEqual([]);
  });
});
