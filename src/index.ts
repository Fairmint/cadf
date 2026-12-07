/**
 * The package root is the consumer: `import { followFeed } from "@fairmint/cadf"`.
 * Publishing, validation, rules, the server and the Canton anchor are on
 * their own subpaths (`@fairmint/cadf/publisher`, `/validate`, ...).
 */
export * from "./consumer/index.js";
