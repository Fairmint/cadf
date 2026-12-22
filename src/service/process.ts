/** The process around the feeds: their jobs, the server, and how it all stops. */
import { createServer, type Server } from "node:http";
import { type AlertLog, errorLogFields, type JobResult } from "../runtime/index.js";
import {
  createFeedHandler,
  type FeedHost,
  type FeedPosition,
  type FeedServerContext,
  type PublicFeedReader,
} from "../server/index.js";
import { LastKnown } from "../server/last-known.js";
import type { ServiceConfig } from "./config.js";
import { type Feed, jobDepsOf } from "./feed.js";
import { nodeListener, setTimeouts } from "./listener.js";
import type { StartOptions } from "./options.js";
import { claimRequests } from "./requests.js";
import type { SourcesModule } from "./sources-module.js";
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

export const DEFAULT_SHUTDOWN_WAIT_MS = 8_000;

/** How often one kind of error of a storage is logged, at most: requests come as often as readers like. */
const MISSED_EVERY_MS = 60_000;

/**
 * Logs `message` with the error for the first request that a storage failed,
 * then once a minute for each kind of error, with how many it left out.
 */
export function warnOfMissed(log: AlertLog, message: string): (error: unknown) => void {
  const kinds = new Map<string, { at: number; left_out: number }>();
  return (error) => {
    const fields = errorLogFields(error);
    const now = performance.now();
    const before = kinds.get(fields.error);
    if (before && now - before.at < MISSED_EVERY_MS) {
      before.left_out += 1;
      return;
    }
    kinds.set(fields.error, { at: now, left_out: 0 });
    log.warn(message, before?.left_out ? { ...fields, left_out: before.left_out } : { ...fields });
  };
}

/**
 * The feed's reader for the `/status` of several feeds, which must not fail
 * with the storage of one: it repeats what that said last, null when it never
 * said anything, and logs so.
 */
export function statusReader(feed: Feed): PublicFeedReader {
  const { reader } = feed.state.storage;
  const newest = new LastKnown<FeedPosition | null, Feed>({ value: null });
  const missed = warnOfMissed(
    feed.options.log,
    "cadf status repeats what the storage said last, if anything",
  );
  const newestSnapshotStart: PublicFeedReader["newestSnapshotStart"] = (feedId, settledBefore) =>
    newest.read(feed, async () => reader.newestSnapshotStart(feedId, settledBefore), missed);
  // Defined, not assigned: the reader may be a frozen object.
  return Object.create(reader, { newestSnapshotStart: { value: newestSnapshotStart } });
}

/** One feed's job on its schedule. Runs of different feeds do not wait for each other. */
export class FeedJob {
  readonly tracker: StatusTracker;
  private readonly sweeper: Sweeper;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly feed: Feed,
    signal: AbortSignal,
    ready?: () => Promise<unknown>,
    reader = feed.state.storage.reader,
  ) {
    const { config, options, clock, methodology, state } = feed;
    const deps = jobDepsOf(feed, signal);
    this.tracker = new StatusTracker(
      { feedId: methodology.feed_id, feedStart: config.feedStart, reader },
      () => clock.now(),
    );
    const { requests } = state;
    this.sweeper = new Sweeper({
      deps,
      log: options.log,
      errorDetail: config.logErrorDetail === true,
      tracker: this.tracker,
      takeRequests: async () =>
        requests
          ? claimRequests(config.stateDir, requests)
          : { taken: [], refused: [], unreadable: [] },
      ...(ready ? { ready } : {}),
    });
  }

  sweep(now: Date = this.feed.clock.now()): Promise<JobResult | null> {
    return this.sweeper.sweep(now);
  }

  /** Runs now, and then every `sweepMinutes`. */
  schedule(): void {
    this.timer = setInterval(() => void this.sweep(), this.feed.config.sweepMinutes * 60_000);
    void this.sweep();
  }

  unschedule(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Waits for the run in progress, for `ms` at most. */
  async end(ms: number): Promise<void> {
    if (!(await this.sweeper.endsWithin(ms)))
      this.feed.options.log.warn(
        "cadf stopped before the run in progress ended; the next start resumes it",
      );
  }
}

/** What is the process's and not a feed's. */
export interface Process {
  /** Of one of the feeds: the base URL, the address, CORS and the log detail are the same in all. */
  config: ServiceConfig;
  options: Pick<StartOptions, "log" | "autoSweep" | "shutdownWaitMs">;
  host: FeedHost | FeedServerContext;
  jobs: readonly FeedJob[];
  stop: AbortController;
  /** Writes what the operator commands read about this service. Called once it has its port. */
  saveStart(): Promise<void>;
  /** The body of `/status`. */
  status(): Promise<unknown>;
  /** Closes the sources, for `ms` at most. Never rejects. */
  closeSources(ms: number): Promise<void>;
}

/** Serves the feeds, `/healthz` and `/status`. Resolves once the server listens. */
async function listen({ config, options, host, status }: Process): Promise<Server> {
  const { origin, pathname } = new URL(config.baseUrl);
  const server = createServer(
    nodeListener({
      handle: createFeedHandler(host, { basePath: pathname, cors: config.cors }),
      origin,
      status,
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
 * Closes a sources module, for `ms` at most: a pool waits for its queries,
 * and Docker kills a process that takes 10 seconds. `late` is logged when that
 * was not enough. Never rejects: whatever the module does, everything of the
 * service's own is done by now.
 */
export async function closeSources(
  loaded: Pick<SourcesModule, "close">,
  { logErrorDetail }: ServiceConfig,
  log: AlertLog,
  ms: number,
  late = "cadf stopped before the sources module had closed",
): Promise<void> {
  const closed = loaded.close().catch((error: unknown) => {
    const errorDetail = logErrorDetail === true;
    log.error("cadf sources module did not close", { ...errorLogFields(error, { errorDetail }) });
  });
  if (!(await endsWithin(closed, ms))) log.warn(late);
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done())));
}

/** Listens, starts the jobs, and says how to stop it all. */
export async function run(process: Process): Promise<Omit<RunningService, "sweep">> {
  const { config, options, jobs, stop } = process;
  const server = await listen(process);
  try {
    // Only now: a start that fails because another service has the port must not
    // change what the operator commands read about that one.
    await process.saveStart();
  } catch (error) {
    await closeServer(server);
    throw error;
  }
  const address = server.address();
  if (options.autoSweep !== false) for (const job of jobs) job.schedule();

  const close = async (): Promise<void> => {
    for (const job of jobs) job.unschedule();
    stop.abort();
    const wait = options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS;
    const deadline = performance.now() + wait;
    await Promise.all(jobs.map((job) => job.end(wait)));
    await closeServer(server);
    await process.closeSources(deadline - performance.now());
  };
  let closed: Promise<void> | null = null;
  return {
    baseUrl: config.baseUrl,
    port: typeof address === "object" && address ? address.port : config.port,
    close: () => {
      closed ??= close();
      return closed;
    },
  };
}
