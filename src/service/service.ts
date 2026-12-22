/**
 * The reference publisher service: one process that publishes a feed on a
 * schedule and serves it. It only wires what the packages already provide:
 * the methodology file, the operator's metric sources, the publisher and the
 * feed job (`runJob`), the Canton anchor (`CantonDeclarationLedger`) and the
 * feed server (`createFeedHandler`). `cadf serve` runs it from the environment
 * (see docs/publishing.md); a host that needs its own signer, store or
 * alerts passes them to `startService`.
 */
import { createServer, type Server } from "node:http";
import { LEDGER_ENV } from "../cli-env.js";
import { toBase64 } from "../core/bytes.js";
import type { SigningKey } from "../core/types.js";
import { isoSeconds } from "../internal/time.js";
import {
  assertMethodologyName,
  assertSeriesKept,
  type Clock,
  type Methodology,
  type MetricSourceRegistry,
  type PublisherContext,
  parseMethodology,
  type Signer,
} from "../publisher/index.js";
import {
  effectiveMethodologyAt,
  errorLogFields,
  type JobDeps,
  type JobResult,
  methodologyWithHash,
} from "../runtime/index.js";
import {
  type ActiveKey,
  bundledMethodologyFrom,
  createFeedHandler,
  DEFAULT_PAGE_SIZE,
  feedUrls,
} from "../server/index.js";
import { DEFAULT_SOURCE_TIMEOUT_SECONDS, type ServiceConfig } from "./config.js";
import { nodeFiles } from "./files.js";
import { nodeListener, setTimeouts } from "./listener.js";
import type { StartOptions } from "./options.js";
import { defaultAlerts, ledgerFromEnv, seedSignerOf } from "./parts.js";
import { claimRequests } from "./requests.js";
import { assertKeysKnown, readRetiredKeys, saveKey } from "./signing-keys.js";
import { importSources, type SourcesModule, sourceProblems } from "./sources-module.js";
import { checkProfiles, logTimes, profilesWith, warnUnknownFreezes } from "./start-checks.js";
import { fileState, memoryState, type ServiceState } from "./state.js";
import { type ServiceFile, writeServiceFile } from "./state-dir.js";
import { StatusTracker } from "./status.js";
import { endsWithin, Sweeper } from "./sweeper.js";

export interface RunningService {
  /** The URL the feed is served at (`CADF_BASE_URL`). */
  baseUrl: string;
  /** The port the server listens on. */
  port: number;
  /** Runs the feed job once, now, unless a run is already in progress (then it waits for that run). */
  sweep(now?: Date): Promise<JobResult | null>;
  /**
   * Stops: asks the run in progress to end, waits for it (`shutdownWaitMs` at
   * most), then closes the server and the sources module, which gets
   * what is left of that time. A run that did not end in time goes on until the
   * process exits; the next start resumes it. A sources module that fails to
   * close is logged.
   */
  close(): Promise<void>;
}

const DEFAULT_SHUTDOWN_WAIT_MS = 8_000;

/** A service whose checks passed: what it publishes and serves with. */
interface Prepared {
  config: ServiceConfig;
  options: StartOptions;
  clock: Clock;
  methodology: Methodology;
  sources: MetricSourceRegistry;
  state: ServiceState;
  signer: Signer;
  active: ActiveKey;
  configuredKeys: SigningKey[];
  publisherParty: string;
}

/** Runs the checks that need the state directory and the signer. Publishes nothing. */
async function prepare(
  config: ServiceConfig,
  options: StartOptions,
  clock: Clock,
  methodology: Methodology,
  sources: MetricSourceRegistry,
): Promise<Prepared> {
  const { log } = options;
  const { demo, stateDir } = config;
  if (demo)
    log.warn(
      "no ledger configured: demo mode, nothing is anchored on Canton or kept after a restart",
      { variable: LEDGER_ENV.url },
    );
  const state = demo
    ? memoryState(methodology, clock, options)
    : await fileState(stateDir, methodology, clock, options);
  await assertMethodologyName(state.archive, methodology);
  await assertSeriesKept(state.storage.store, methodology);
  await warnUnknownFreezes(methodology, state.freezes, log);

  const feedId = methodology.feed_id;
  const signer = options.signer ?? (await seedSignerOf(config, feedId));
  const publicKey = toBase64(await signer.publicKey());
  const active: ActiveKey = { keyId: signer.keyId, alg: signer.alg, publicKey };
  const configuredKeys = [
    ...(config.retiredKeysFile ? readRetiredKeys(nodeFiles, config.retiredKeysFile) : []),
    ...(options.configuredKeys ?? []),
  ];
  const saved = demo ? null : { ops: nodeFiles, stateDir };
  const now = clock.now();
  await assertKeysKnown({
    feedId,
    active,
    configured: configuredKeys,
    ...state.storage,
    saved,
    now: isoSeconds(now),
  });
  logTimes(config, now, log);
  const publisherParty = config.publisherParty ?? `demo-publisher::1220${"0".repeat(64)}`;
  return {
    config,
    options,
    clock,
    methodology,
    sources,
    state,
    signer,
    active,
    configuredKeys,
    publisherParty,
  };
}

/** Writes what the service now runs with, for the operator commands and a later key change. */
async function saveStart(prepared: Prepared): Promise<void> {
  const { config, options, clock, methodology, active } = prepared;
  if (config.demo) return;
  await saveKey(nodeFiles, config.stateDir, active);
  const file: ServiceFile = {
    methodology,
    sweepMinutes: config.sweepMinutes,
    takesCorrections: !options.corrections,
    takesFreezes: !options.freezes,
    fileStore: !options.storage,
  };
  await writeServiceFile(nodeFiles, config.stateDir, file, clock.now());
}

function jobDepsOf(prepared: Prepared, signal: AbortSignal): JobDeps {
  const { config, options, clock, methodology, sources, state, signer, publisherParty } = prepared;
  const timeout = config.sourceTimeoutSeconds ?? DEFAULT_SOURCE_TIMEOUT_SECONDS;
  const context: Omit<PublisherContext, "methodology"> = {
    config: {
      network: config.network,
      mode: config.mode,
      padToTreeSize: 0,
      methodologyUrl: feedUrls(config.baseUrl, methodology.feed_id).methodology,
      observers: config.observers,
      publisherParty,
      feedStart: config.feedStart,
      ...(timeout > 0 ? { sourceTimeoutMs: timeout * 1000 } : {}),
    },
    adapters: {
      sources,
      store: state.storage.store,
      ledger: options.ledger ?? ledgerFromEnv(options.env, publisherParty, clock, config.demo),
      signer,
      archive: state.archive,
      clock,
    },
  };
  return {
    methodology,
    // A freeze made to get a stuck day going must hold for that day too.
    effectiveMethodology: effectiveMethodologyAt(state.freezes, methodology, {
      includeCurrent: true,
    }),
    methodologyFor: methodologyWithHash(state.freezes, methodology, state.earlier),
    context: (m) => ({ ...context, methodology: m }),
    alerts: options.alerts ?? defaultAlerts(options.log, config.logErrorDetail === true),
    corrections: state.corrections,
    signal,
  };
}

function feedHandlerOf(prepared: Prepared) {
  const { config, clock, methodology, state, active, configuredKeys, publisherParty } = prepared;
  return createFeedHandler(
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
      reader: state.storage.reader,
      archive: state.archive,
      activeKey: async () => active,
      baseUrl: config.baseUrl,
      feedStart: config.feedStart,
      now: () => clock.now(),
    },
    { basePath: new URL(config.baseUrl).pathname, cors: config.cors },
  );
}

/** Serves the feed, `/healthz` and `/status`. Resolves once the server listens. */
async function listen(prepared: Prepared, tracker: StatusTracker): Promise<Server> {
  const { config, options } = prepared;
  const server = createServer(
    nodeListener({
      handle: feedHandlerOf(prepared),
      origin: new URL(config.baseUrl).origin,
      status: () => tracker.status(),
      log: options.log,
    }),
  );
  setTimeouts(server);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(config.port, config.host, done);
  });
  return server;
}

/**
 * Closes the sources module, for `ms` at most: a pool waits for its queries,
 * and Docker kills a process that takes 10 seconds. Never rejects: whatever
 * the module does, everything of the service's own is done by now.
 */
async function closeSources(
  loaded: SourcesModule,
  { logErrorDetail }: ServiceConfig,
  { log, shutdownWaitMs = DEFAULT_SHUTDOWN_WAIT_MS }: StartOptions,
  ms = shutdownWaitMs,
): Promise<void> {
  const closed = loaded.close().catch((error: unknown) => {
    const errorDetail = logErrorDetail === true;
    log.error("cadf sources module did not close", { ...errorLogFields(error, { errorDetail }) });
  });
  if (!(await endsWithin(closed, ms)))
    log.warn("cadf stopped before the sources module had closed");
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done())));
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
  const given = options.sources;
  const loaded: SourcesModule = given
    ? { build: async () => given, close: async () => {} }
    : await importSources(config.sourcesModule, options.env);
  try {
    const sources = await loaded.build();
    const from = given ? "the given sources" : config.sourcesModule;
    const problems = sourceProblems(methodology, sources, from);
    if (problems.length > 0) throw new Error(problems.join("; "));
    const prepared = await prepare(config, options, clock, methodology, sources);
    return await run(prepared, loaded);
  } catch (error) {
    // Neither its own error nor its wait may hide why the start failed.
    await closeSources(loaded, config, options);
    throw error;
  }
}

async function run(prepared: Prepared, loaded: SourcesModule): Promise<RunningService> {
  const { config, options, clock, methodology, state } = prepared;
  const stop = new AbortController();
  const deps = jobDepsOf(prepared, stop.signal);
  const { reader } = state.storage;
  const feed = { feedId: methodology.feed_id, feedStart: config.feedStart, reader };
  const tracker = new StatusTracker(feed, () => clock.now());
  const server = await listen(prepared, tracker);
  try {
    // Only now: a start that fails because another service has the port must not
    // change what the operator commands read about that one.
    await saveStart(prepared);
  } catch (error) {
    await closeServer(server);
    throw error;
  }
  const address = server.address();

  const { requests } = state;
  const sweeper = new Sweeper({
    deps,
    log: options.log,
    errorDetail: config.logErrorDetail === true,
    tracker,
    takeRequests: async () =>
      requests
        ? claimRequests(config.stateDir, requests)
        : { taken: [], refused: [], unreadable: [] },
  });
  const sweep = (now: Date = clock.now()): Promise<JobResult | null> => sweeper.sweep(now);
  const timer =
    options.autoSweep === false
      ? null
      : setInterval(() => void sweep(), config.sweepMinutes * 60_000);
  if (timer) void sweep();

  const close = async (): Promise<void> => {
    if (timer) clearInterval(timer);
    stop.abort();
    const wait = options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS;
    const deadline = performance.now() + wait;
    if (!(await sweeper.endsWithin(wait)))
      options.log.warn("cadf stopped before the run in progress ended; the next start resumes it");
    await closeServer(server);
    await closeSources(loaded, config, options, deadline - performance.now());
  };
  let closed: Promise<void> | null = null;
  return {
    baseUrl: config.baseUrl,
    port: typeof address === "object" && address ? address.port : config.port,
    sweep,
    close: () => {
      closed ??= close();
      return closed;
    },
  };
}
