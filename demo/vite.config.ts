import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * The demo builds from this repository's source, not from npm: the aliases
 * point `@fairmint/cadf` and its `consumer`, `core` and `testing` entries at `../src`, so no npm
 * login is needed and the site always shows the code on its branch.
 *
 * `DEMO_BASE_PATH` sets the public path (GitHub Pages project sites serve
 * under `/<repo>/`); unset, the site is served at `/`.
 */
export default defineConfig({
  base: process.env.DEMO_BASE_PATH || "/",
  resolve: {
    alias: [
      {
        find: /^@fairmint\/cadf$/,
        replacement: fileURLToPath(new URL("../src/index.ts", import.meta.url)),
      },
      {
        find: /^@fairmint\/cadf\/consumer$/,
        replacement: fileURLToPath(new URL("../src/consumer/index.ts", import.meta.url)),
      },
      {
        find: /^@fairmint\/cadf\/core$/,
        replacement: fileURLToPath(new URL("../src/core/index.ts", import.meta.url)),
      },
      {
        find: /^@fairmint\/cadf\/testing$/,
        replacement: fileURLToPath(new URL("../src/testing/index.ts", import.meta.url)),
      },
    ],
  },
  // The sample feed's worker imports the testing entry, which splits into chunks.
  worker: { format: "es" },
  server: { fs: { allow: [root] } },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    // Mantine and its charts make one ~300 kB (gzip) bundle, all of it needed on first paint.
    chunkSizeWarningLimit: 1200,
    rolldownOptions: {
      // Mantine marks its modules "use client" for React Server Components; a bundle ignores it.
      onwarn(warning, warn) {
        if (warning.code !== "MODULE_LEVEL_DIRECTIVE") warn(warning);
      },
    },
  },
});
