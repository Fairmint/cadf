import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
  // The examples import the package by name, as a user does; tests run them against src/.
  resolve: {
    alias: [
      { find: /^@fairmint\/cadf$/, replacement: `${src}/index.ts` },
      { find: /^@fairmint\/cadf\/([a-z]+)$/, replacement: `${src}/$1/index.ts` },
    ],
  },
  test: {
    environment: "node",
    // Some tests replay a feed at every point it can stop at: seconds alone, longer on a busy machine.
    testTimeout: 30_000,
    // The live tests share one ledger, and its limits.
    fileParallelism: !process.env.CADF_TEST_LEDGER_URL,
    include: ["test/**/*.test.ts"],
    exclude: ["dist/**", "daml/**", "node_modules/**"],
  },
});
