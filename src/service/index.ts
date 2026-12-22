/**
 * `@fairmint/cadf/service`: the reference publisher service as a library.
 * `startService` is what `cadf serve` runs; pass it your own signer, store,
 * archive, ledger, sources or alerts to replace one part and keep the rest.
 * The file adapters serve one process over one state directory.
 * docs/publishing.md, "Extend the service", has an example.
 *
 * @module @fairmint/cadf/service
 */
export type { Env } from "../cli-env.js";
export {
  DEFAULT_SOURCE_TIMEOUT_SECONDS,
  type ProvidedParts,
  SERVICE_ENV,
  type ServiceConfig,
  serviceConfigFromEnv,
} from "./config.js";
export { FileArchive, FileStore, StoreChangedError } from "./file-adapters.js";
export { FileCorrectionQueue } from "./file-corrections.js";
export { FileFreezeStore } from "./file-freezes.js";
export type { ServiceStorage, StartOptions } from "./options.js";
export { type RunningService, startService } from "./service.js";
export type { RunOutcome, ServiceStatus } from "./status.js";
