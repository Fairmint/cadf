/**
 * `@fairmint/cadf/service`: the reference publisher service as a library.
 * `startService` is what `cadf serve` runs, and `startFeeds` what it runs with
 * several feeds (`CADF_FEEDS`); pass it your own signer, store,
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
export { type RunningFeeds, startFeeds } from "./feeds.js";
export { type FeedsConfig, feedsConfigFromEnv } from "./feeds-config.js";
export { FileArchive, FileStore, StoreChangedError } from "./file-adapters.js";
export { FileCorrectionQueue } from "./file-corrections.js";
export { FileFreezeStore } from "./file-freezes.js";
export type { FeedParts, FeedsOptions, ServiceStorage, StartOptions } from "./options.js";
export { type RunningService, startService } from "./service.js";
export type { FeedsStatus, RunOutcome, ServiceStatus } from "./status.js";
