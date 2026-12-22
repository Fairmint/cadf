/** What a host can give the service in place of its own parts. */
import type { Env } from "../cli-env.js";
import type { SigningKey } from "../core/types.js";
import type {
  ArchiveWriter,
  Clock,
  LedgerClient,
  MetricSourceRegistry,
  Signer,
  Store,
} from "../publisher/index.js";
import type { AlertLog, AlertSink, CorrectionQueue, FreezeStore } from "../runtime/index.js";
import type { ArchiveReader, PublicFeedReader } from "../server/index.js";

/** A store with the reader that serves what it holds; `MemoryFeedReader.fromStore` is one. */
export interface ServiceStorage {
  store: Store;
  reader: PublicFeedReader;
}

/**
 * What a host gives the service instead of what it would make from the
 * configuration. Each part is optional and replaces one default. Give the
 * same `signer`, `ledger` and `sources` to `serviceConfigFromEnv`, so it does
 * not ask for their variables.
 */
export interface StartOptions {
  /** Read by a sources factory, and for the ledger's `CADF_LEDGER_*` variables. */
  env: Env;
  log: AlertLog;
  /** Run the job at start and then every `sweepMinutes`. Default true. */
  autoSweep?: boolean;
  /** The metric sources, instead of the module `CADF_SOURCES` names. */
  sources?: MetricSourceRegistry;
  /** Default: `CantonDeclarationLedger` over `CADF_LEDGER_JSON_API_URL`. */
  ledger?: LedgerClient;
  /** Default: a seed signer over `CADF_SIGNING_SEED`. Its `keyId` should follow `signingKeyIdFor`. */
  signer?: Signer;
  /** Default: a `FileStore` in the state directory. */
  storage?: ServiceStorage;
  /** Default: a `FileArchive` in the state directory. It must read back what it wrote. */
  archive?: ArchiveWriter & ArchiveReader;
  /** Default: `logAlertSink` over `log`. What reaches it is restricted (`AlertSink`). */
  alerts?: AlertSink;
  /** Default: a `FileCorrectionQueue`, which `cadf correct` files requests for. */
  corrections?: CorrectionQueue;
  /** Default: a `FileFreezeStore`, which `cadf freeze` and `cadf unfreeze` change. */
  freezes?: Pick<FreezeStore, "load" | "history">;
  /** Keys that signed earlier items, beside those in the file `CADF_RETIRED_KEYS` names. */
  configuredKeys?: readonly SigningKey[];
  /** The time runs and the server go by. Default: the system's. */
  clock?: Clock;
  /**
   * How long `close` waits for the run in progress and then for the sources
   * module's `close`, together. Default 8,000: Docker kills after 10 s.
   */
  shutdownWaitMs?: number;
}

/** The parts of `StartOptions` that are a feed's own. */
export type FeedParts = Omit<
  StartOptions,
  "env" | "log" | "autoSweep" | "clock" | "shutdownWaitMs"
>;

/** What a host gives `startFeeds`; as in `StartOptions`, each part replaces one default. */
export interface FeedsOptions
  extends Pick<StartOptions, "env" | "log" | "autoSweep" | "clock" | "shutdownWaitMs"> {
  /**
   * The parts of one feed, by its feed id. A signer signs under a key id of
   * its feed's own, also when the key is the same (`signingKeyIdFor`). Give
   * the same `signer`, `ledger` and `sources` to `feedsConfigFromEnv`.
   */
  parts?(feedId: string): FeedParts;
}
