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
    include: ["test/**/*.test.ts"],
    exclude: ["dist/**", "daml/**", "node_modules/**"],
  },
});
