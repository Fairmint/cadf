/**
 * The reference publisher service: one process that publishes a feed on a
 * schedule and serves it. It only wires what the packages already provide:
 * the methodology file, the operator's metric sources, the publisher and the
 * feed job (`runJob`), the Canton anchor (`CantonDeclarationLedger`) and the
 * feed server (`createFeedHandler`). `cadf serve` runs it from the environment
 * (see docs/publishing.md); a host that needs its own signer, store or
 * alerts passes them to `startService`.
 */
import { createServer } from "node:http";
import { join } from "node:path";
import { CantonDeclarationLedger, jsonApiLedger } from "../canton/index.js";
import { type Env, LEDGER_ENV, tokenFromEnv } from "../cli-env.js";
import { toBase64 } from "../core/bytes.js";
import { ed25519SeedSigner, mlDsa65SeedSigner, signingKeyIdFor } from "../core/index.js";
import type { SigningKey } from "../core/types.js";
import {
  type ArchiveWriter,
  assertMethodologyName,
  type Clock,
  type LedgerClient,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type MetricSourceRegistry,
  type PublisherContext,
  parseMethodology,
  type Signer,
  type Store,
} from "../publisher/index.js";
import {
  type AlertLog,
  type AlertSink,
  type CorrectionQueue,
  effectiveMethodologyAt,
  errorLogFields,
  type FreezeStore,
  type JobDeps,
  type JobResult,
  logAlertSink,
  MemoryCorrectionQueue,
  MemoryFreezeStore,
  methodologyWithHash,
  runJob,
} from "../runtime/index.js";
import {
  type ActiveKey,
  type ArchiveReader,
  bundledMethodologyFrom,
  createFeedHandler,
  DEFAULT_PAGE_SIZE,
  feedUrls,
  MemoryFeedReader,
  type PublicFeedReader,
} from "../server/index.js";
import { DEFAULT_SOURCE_TIMEOUT_SECONDS, SERVICE_ENV, type ServiceConfig } from "./config.js";
import { FileArchive, FileStore } from "./file-adapters.js";
import { FileCorrectionQueue } from "./file-corrections.js";
import { FileFreezeStore } from "./file-freezes.js";
import { nodeFiles } from "./files.js";
import { nodeListener, setTimeouts } from "./listener.js";
import { earlierMethodologies, saveMethodology } from "./methodologies.js";
import { claimRequests, type RequestTargets, requestDir } from "./requests.js";
import { assertKeysKnown, readRetiredKeys, saveKey } from "./signing-keys.js";
import { type LoadedSources, loadSources, sourceProblems } from "./sources-module.js";
import { checkProfiles, logTimes, profilesWith, warnUnknownFreezes } from "./start-checks.js";
import { type ServiceFile, stateFiles, writeServiceFile } from "./state-dir.js";
import { StatusTracker } from "./status.js";

export interface RunningService {
  /** The URL the feed is served at (`CADF_BASE_URL`). */
  baseUrl: string;
  /** The port the server listens on. */
  port: number;
  /** Runs the feed job once, now, unless a run is already in progress (then it waits for that run). */
  sweep(now?: Date): Promise<JobResult | null>;
  /**
   * Stops: asks the run in progress to end, waits for it (`shutdownWaitMs` at
   * most), then closes the server and the sources module. A run that did not
   * end in time goes on until the process exits; the next start resumes it.
   */
  close(): Promise<void>;
}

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
  /** How long `close` waits for the run in progress. Default 8,000: Docker kills after 10 s. */
  shutdownWaitMs?: number;
}

const DEFAULT_SHUTDOWN_WAIT_MS = 8_000;
const STILL_RUNNING_MINUTES = 10;

/** Everything of a service that keeps state: in files, or in memory for a demo. */
interface State {
  storage: ServiceStorage;
  archive: ArchiveWriter & ArchiveReader;
  corrections: CorrectionQueue;
  freezes: Pick<FreezeStore, "load" | "history">;
  /** Where operator requests are recorded; null when the service takes none. */
  requests: RequestTargets | null;
  earlier: Methodology[];
}

function memoryState(methodology: Methodology, clock: Clock, options: StartOptions): State {
  const store = new MemoryStore();
  const memory = new MemoryArchive();
  const now = () => clock.now();
  return {
    storage: options.storage ?? {
      store,
      reader: MemoryFeedReader.fromStore(store, methodology.feed_id),
    },
    archive: options.archive ?? {
      put: (k, b, t) => memory.put(k, b, t),
      get: async (k) => memory.text(k) ?? null,
    },
    corrections: options.corrections ?? new MemoryCorrectionQueue(methodology, now),
    freezes: options.freezes ?? new MemoryFreezeStore(now),
    requests: null,
    earlier: [],
  };
}

function fileStorage(stateDir: string, feedId: string): ServiceStorage {
  const store = new FileStore(stateDir);
  return { store, reader: MemoryFeedReader.fromStore(store, feedId) };
}

async function fileState(
  config: ServiceConfig,
  methodology: Methodology,
  clock: Clock,
  options: StartOptions,
): Promise<State> {
  const { stateDir } = config;
  const files = stateFiles(stateDir);
  const now = () => clock.now();
  const corrections = options.corrections
    ? null
    : new FileCorrectionQueue(files.corrections, methodology, now);
  const freezes = options.freezes ? null : new FileFreezeStore(files.freezes, now);
  // Made here, so that the service can remove what another user files into it.
  nodeFiles.makeDir(requestDir(stateDir));
  const hash = await saveMethodology(nodeFiles, stateDir, methodology);
  return {
    storage: options.storage ?? fileStorage(stateDir, methodology.feed_id),
    archive: options.archive ?? new FileArchive(join(stateDir, "archive")),
    corrections: options.corrections ?? (corrections as FileCorrectionQueue),
    freezes: options.freezes ?? (freezes as FileFreezeStore),
    requests: { methodology, corrections, freezes },
    earlier: earlierMethodologies(nodeFiles, stateDir, methodology.feed_id, hash, options.log),
  };
}

async function signerOf(config: ServiceConfig, feedId: string): Promise<Signer> {
  const seed = config.signingSeed ?? crypto.getRandomValues(new Uint8Array(32));
  const alg = config.signingAlg;
  const seedSigner = alg === "ml-dsa-65" ? mlDsa65SeedSigner : ed25519SeedSigner;
  const publicKey = await seedSigner("", seed).publicKey();
  return seedSigner(signingKeyIdFor(feedId, publicKey, alg), seed);
}

function ledgerOf(
  config: ServiceConfig,
  options: StartOptions,
  publisherParty: string,
  clock: Clock,
) {
  if (options.ledger) return options.ledger;
  if (config.demo) return new MemoryLedger(clock);
  const token = tokenFromEnv(options.env);
  return new CantonDeclarationLedger({
    api: jsonApiLedger({ url: options.env[LEDGER_ENV.url] ?? "", ...(token ? { token } : {}) }),
    publisherParty,
  });
}

/** The default alerts: safe log lines, and once, on the first failure, how to see more. */
function defaultAlerts(log: AlertLog, errorDetail: boolean): AlertSink {
  const sink = logAlertSink(log, { errorDetail });
  let hinted = errorDetail;
  const hint = () => {
    if (hinted) return;
    hinted = true;
    log.info(
      `cadf: the log names a failure and leaves its message out, because it can quote source data. Set ${SERVICE_ENV.logErrorDetail}=1 to log messages and waiting reasons, where the log is as restricted as that data`,
    );
  };
  return {
    ...sink,
    failed(what, error) {
      sink.failed(what, error);
      hint();
    },
    waiting(date, reason, error) {
      sink.waiting(date, reason, error);
      hint();
    },
  };
}

/** Warns every `minutes` for as long as a run goes on; returns how to stop. */
export function watchRun(log: AlertLog, minutes = STILL_RUNNING_MINUTES): () => void {
  let passed = 0;
  const timer = setInterval(() => {
    passed += minutes;
    log.warn("cadf sweep still running", { minutes: passed });
  }, minutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

/** Whether `run` ended within `ms`. */
async function endsWithin(run: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), ms);
  });
  try {
    return await Promise.race([run.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the service: checks everything that could not be put right after
 * publication, then serves, then runs the job. It rejects, before it serves
 * or publishes anything, when the methodology, its sources, its name or the
 * signing keys do not hold; the message says what to do.
 */
export async function startService(
  config: ServiceConfig,
  options: StartOptions,
): Promise<RunningService> {
  const clock = options.clock ?? { now: () => new Date() };
  const file = nodeFiles.read(config.methodologyFile);
  if (file === null) throw new Error(`${config.methodologyFile} does not exist`);
  const methodology = parseMethodology(new TextDecoder().decode(file));
  checkProfiles(methodology, profilesWith(nodeFiles, config.profileFiles ?? []), options.log);
  const loaded: LoadedSources = options.sources
    ? { sources: options.sources, close: async () => {} }
    : await loadSources(config.sourcesModule, options.env);
  try {
    return await startWith(config, options, clock, methodology, loaded);
  } catch (error) {
    await loaded.close();
    throw error;
  }
}

async function startWith(
  config: ServiceConfig,
  options: StartOptions,
  clock: Clock,
  methodology: Methodology,
  loaded: LoadedSources,
): Promise<RunningService> {
  const { log } = options;
  const feedId = methodology.feed_id;
  const problems = sourceProblems(
    methodology,
    loaded.sources,
    options.sources ? "the given sources" : config.sourcesModule,
  );
  if (problems.length > 0) throw new Error(problems.join("; "));

  if (config.demo)
    log.warn(
      "no ledger configured: demo mode, nothing is anchored on Canton or kept after a restart",
      { variable: LEDGER_ENV.url },
    );
  const state = config.demo
    ? memoryState(methodology, clock, options)
    : await fileState(config, methodology, clock, options);
  const { storage, archive, freezes, corrections } = state;
  await assertMethodologyName(archive, methodology);
  await warnUnknownFreezes(methodology, freezes, log);

  const signer = options.signer ?? (await signerOf(config, feedId));
  const active: ActiveKey = {
    keyId: signer.keyId,
    alg: signer.alg,
    publicKey: toBase64(await signer.publicKey()),
  };
  const configuredKeys = [
    ...(config.retiredKeysFile ? readRetiredKeys(nodeFiles, config.retiredKeysFile) : []),
    ...(options.configuredKeys ?? []),
  ];
  const saved = config.demo ? null : { ops: nodeFiles, stateDir: config.stateDir };
  await assertKeysKnown({ feedId, active, configured: configuredKeys, ...storage, saved });
  if (saved) {
    await saveKey(nodeFiles, config.stateDir, active);
    const service: ServiceFile = {
      methodology,
      sweepMinutes: config.sweepMinutes,
      takesCorrections: !options.corrections,
      takesFreezes: !options.freezes,
      fileStore: !options.storage,
    };
    await writeServiceFile(nodeFiles, config.stateDir, service, clock.now());
  }
  logTimes(config, clock.now(), log);

  const publisherParty = config.publisherParty ?? `demo-publisher::1220${"0".repeat(64)}`;
  const timeout = config.sourceTimeoutSeconds ?? DEFAULT_SOURCE_TIMEOUT_SECONDS;
  const publisherContext: Omit<PublisherContext, "methodology"> = {
    config: {
      network: config.network,
      mode: config.mode,
      padToTreeSize: 0,
      methodologyUrl: feedUrls(config.baseUrl, feedId).methodology,
      observers: config.observers,
      publisherParty,
      feedStart: config.feedStart,
      ...(timeout > 0 ? { sourceTimeoutMs: timeout * 1000 } : {}),
    },
    adapters: {
      sources: loaded.sources,
      store: storage.store,
      ledger: ledgerOf(config, options, publisherParty, clock),
      signer,
      archive,
      clock,
    },
  };
  const stop = new AbortController();
  const errorDetail = config.logErrorDetail === true;
  const deps: JobDeps = {
    methodology,
    // A freeze made to get a stuck day going must hold for that day too.
    effectiveMethodology: effectiveMethodologyAt(freezes, methodology, { includeCurrent: true }),
    methodologyFor: methodologyWithHash(freezes, methodology, state.earlier),
    context: (m) => ({ ...publisherContext, methodology: m }),
    alerts: options.alerts ?? defaultAlerts(log, errorDetail),
    corrections,
    signal: stop.signal,
  };

  const handle = createFeedHandler(
    {
      config: {
        network: config.network,
        publisher: { partyId: publisherParty, displayName: config.displayName, cnsName: null },
        feedTitle: config.feedTitle ?? methodology.name,
        mode: config.mode,
        observers: config.observers,
        configuredKeys,
        pageSize: DEFAULT_PAGE_SIZE,
        settleSeconds: config.settleSeconds,
      },
      bundled: bundledMethodologyFrom(methodology),
      reader: storage.reader,
      archive,
      activeKey: async () => active,
      baseUrl: config.baseUrl,
      feedStart: config.feedStart,
      now: () => clock.now(),
    },
    { basePath: new URL(config.baseUrl).pathname, cors: config.cors },
  );
  const tracker = new StatusTracker(
    { feedId, feedStart: config.feedStart, reader: storage.reader },
    () => clock.now(),
  );
  const server = createServer(
    nodeListener({
      handle,
      origin: new URL(config.baseUrl).origin,
      status: () => tracker.status(),
      log,
    }),
  );
  setTimeouts(server);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(config.port, config.host, done);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  const takeRequests = async (): Promise<void> => {
    if (!state.requests) return;
    try {
      const { taken, refused } = await claimRequests(config.stateDir, state.requests);
      for (const request of taken) log.info("cadf operator request taken up", { ...request });
      // Why is in the refused file, for `cadf requests`: it can quote what a person wrote.
      for (const { id } of refused) log.warn("cadf operator request refused", { id });
    } catch (error) {
      // A request that cannot be read must not stop the day from being published.
      const fields = errorLogFields(error, { errorDetail });
      log.error("cadf operator requests could not be taken up", { ...fields });
    }
  };
  const runOnce = async (now: Date): Promise<JobResult | null> => {
    const unwatch = watchRun(log);
    tracker.begin();
    let result: JobResult | null = null;
    try {
      await takeRequests();
      result = await runJob(deps, now);
    } catch (error) {
      log.error("cadf job failed", { ...errorLogFields(error, { errorDetail }) });
    } finally {
      unwatch();
      tracker.end(result);
    }
    return result;
  };

  // Runs of one feed must not overlap. A sweep asked for while one runs gets that run's
  // result instead of queueing another: a run slower than the interval would otherwise
  // pile up timer sweeps without bound.
  let running: Promise<JobResult | null> | null = null;
  const sweep = (now: Date = clock.now()): Promise<JobResult | null> => {
    running ??= runOnce(now).finally(() => {
      running = null;
    });
    return running;
  };
  const timer =
    options.autoSweep === false
      ? null
      : setInterval(() => void sweep(), config.sweepMinutes * 60_000);
  if (timer) void sweep();

  let closed: Promise<void> | null = null;
  const close = async (): Promise<void> => {
    if (timer) clearInterval(timer);
    stop.abort();
    const wait = options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS;
    if (running && !(await endsWithin(running, wait)))
      log.warn("cadf stopped before the run in progress ended; the next start resumes it");
    server.closeAllConnections();
    await new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done())));
    await loaded.close();
  };
  return {
    baseUrl: config.baseUrl,
    port,
    sweep,
    close: () => {
      closed ??= close();
      return closed;
    },
  };
}
