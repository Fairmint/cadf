/**
 * The service with several feeds under one base URL: `cadf serve` with
 * `CADF_FEEDS`. Each feed is prepared and run as the feed of `startService`
 * is; this adds only what they share and what must not clash.
 */
import { resolve } from "node:path";
import { errorText } from "../internal/util.js";
import type { Methodology, MetricSourceRegistry } from "../publisher/index.js";
import { type AlertLog, errorLogFields, type JobResult } from "../runtime/index.js";
import {
  discoveryResponse,
  type FeedHost,
  FeedHttpError,
  methodologyResponse,
} from "../server/index.js";
import { DEFAULT_SOURCE_TIMEOUT_SECONDS } from "./config.js";
import { type Feed, prepareFeed, readFeedMethodology, saveStart, serverContextOf } from "./feed.js";
import { type FeedProblem, type FeedsConfig, feedsProblems, problemText } from "./feeds-config.js";
import { nodeFiles } from "./files.js";
import type { FeedsOptions, StartOptions } from "./options.js";
import {
  closeSources,
  DEFAULT_SHUTDOWN_WAIT_MS,
  FeedJob,
  type RunningService,
  run,
} from "./process.js";
import {
  assertSources,
  GIVEN,
  type ReopenedSources,
  reopenedSources,
  SourcesUnavailableError,
} from "./sources-module.js";
import { writeFeedDirs } from "./state-dir.js";
import type { FeedsStatus } from "./status.js";
import { endsWithin } from "./sweeper.js";

export interface RunningFeeds extends Omit<RunningService, "sweep"> {
  /** Runs one feed's job once, now, as `RunningService.sweep`. */
  sweep(feedId: string, now?: Date): Promise<JobResult | null>;
}

/** How long a start waits for a sources factory, at most; then the feed is served, and its first run waits on. */
const SOURCES_START_WAIT_MS = 10_000;

/** `log`, with the feed named in every line. */
function logOfFeed(log: AlertLog, feedId: string): AlertLog {
  return {
    info: (message, data) => log.info(message, { feedId, ...data }),
    warn: (message, data) => log.warn(message, { feedId, ...data }),
    error: (message, data) => log.error(message, { feedId, ...data }),
  };
}

function throwFeedProblems(problems: readonly FeedProblem[]): void {
  if (problems.length > 0) throw new Error(problems.map(problemText).join("\n"));
}

/** Runs `step` for every feed, and throws one error that names each feed it failed for. */
async function forEachFeed<F extends { feedId: string }, T>(
  feeds: readonly F[],
  step: (feed: F) => T | Promise<T>,
): Promise<T[]> {
  const results = await Promise.allSettled(feeds.map(async (feed) => step(feed)));
  throwFeedProblems(
    results.flatMap((r, i) =>
      r.status === "rejected"
        ? [{ feedId: (feeds[i] as F).feedId, text: errorText(r.reason) }]
        : [],
    ),
  );
  return results.map((r) => (r as PromiseFulfilledResult<T>).value);
}

/** The sources of one feed, which may not be there yet. */
class FeedSources {
  private registry: MetricSourceRegistry | null = null;

  constructor(
    private readonly methodology: Methodology,
    private readonly from: string,
    private readonly module: Pick<ReopenedSources, "open">,
    private readonly timeoutMs: number,
  ) {}

  /** Opens them, unless that was done. */
  async ready(waitMs = this.timeoutMs): Promise<void> {
    if (this.registry) return;
    const opened = this.module.open();
    if (waitMs > 0 && !(await endsWithin(opened, waitMs)))
      throw new SourcesUnavailableError(this.from);
    this.registry = assertSources(this.methodology, await opened, this.from);
  }

  current(): MetricSourceRegistry {
    if (!this.registry) throw new SourcesUnavailableError(this.from);
    return this.registry;
  }
}

/** Throws when the routes would answer 503 for these feeds together, for what only their state shows. */
async function assertServedTogether(host: FeedHost, feeds: readonly Feed[]): Promise<void> {
  const signers = new Map<string, string>();
  for (const { active, methodology } of feeds) {
    const other = signers.get(active.keyId);
    // Discovery lists a key once, with one first use, and each feed's differs.
    if (other !== undefined)
      throw new Error(
        `feeds ${other} and ${methodology.feed_id} sign under one key id, ${active.keyId}; one key may sign for both, under an id of each feed's own (signingKeyIdFor)`,
      );
    signers.set(active.keyId, methodology.feed_id);
  }
  await discoveryResponse(host);
  for (const { name } of feeds.flatMap((f) => [f.methodology, ...f.state.earlier]))
    await methodologyResponse(host, name).catch((error: unknown) => {
      if (!(error instanceof FeedHttpError && error.status === 404)) throw error;
    });
}

/**
 * Starts one service that publishes several feeds under one base URL. Each
 * feed has its own state directory and its own job, so one that fails or
 * waits stops no other. The start is refused, as `startService` refuses it,
 * when anything of any feed does not hold, and the error names every such
 * feed: a feed left out would be gone from discovery for its readers. Only
 * a sources factory that fails is no reason: the feed is served from its
 * state, and each run calls the factory again.
 */
export async function startFeeds(
  config: FeedsConfig,
  options: FeedsOptions,
): Promise<RunningFeeds> {
  const { log } = options;
  const clock = options.clock ?? { now: () => new Date() };
  const waitMs = options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS;
  const entries = [...config.feeds].map(([feedId, feedConfig]) => ({
    feedId,
    config: feedConfig,
    options: {
      ...options.parts?.(feedId),
      env: options.env,
      log: logOfFeed(log, feedId),
    } satisfies StartOptions,
  }));
  const [first] = entries;
  if (!first) throw new Error("no feed is configured");
  const methodologies = await forEachFeed(entries, (e) =>
    readFeedMethodology(e.config, e.options.log),
  );
  throwFeedProblems(
    feedsProblems(new Map(entries.map((e, i) => [e.feedId, methodologies[i] as Methodology]))),
  );

  // Two feeds may name one module: it is one, and its `close` ends what both use.
  const modules = new Map<string, { module: Promise<ReopenedSources>; log: AlertLog }>();
  const moduleOf = (file: string, moduleLog: AlertLog): Promise<ReopenedSources> => {
    const path = resolve(file);
    const module = modules.get(path)?.module ?? reopenedSources(file, options.env);
    if (!modules.has(path)) modules.set(path, { module, log: moduleLog });
    return module;
  };
  const closeAll = async (ms: number): Promise<void> => {
    await Promise.all(
      [...modules.values()].map(async ({ module, log: moduleLog }) => {
        const loaded = await module.catch(() => null);
        if (loaded) await closeSources(loaded, first.config, moduleLog, ms);
      }),
    );
  };

  try {
    const prepared = await forEachFeed(entries, async (e) => {
      const methodology = methodologies[entries.indexOf(e)] as Methodology;
      const given = e.options.sources;
      const module = given
        ? { open: async () => given }
        : await moduleOf(e.config.sourcesModule, e.options.log);
      const seconds = e.config.sourceTimeoutSeconds ?? DEFAULT_SOURCE_TIMEOUT_SECONDS;
      const wait = Math.min(SOURCES_START_WAIT_MS, seconds > 0 ? seconds * 1000 : Infinity);
      const from = given ? GIVEN : e.config.sourcesModule;
      const sources = new FeedSources(methodology, from, module, seconds * 1000);
      await sources.ready(wait).catch((error: unknown) => {
        if (!(error instanceof SourcesUnavailableError)) throw error;
        const errorDetail = e.config.logErrorDetail === true;
        e.options.log.error("cadf sources are not available; each run asks for them again", {
          ...errorLogFields(error, { errorDetail }),
        });
      });
      const feed = await prepareFeed(e.config, e.options, clock, methodology, () =>
        sources.current(),
      );
      return { feedId: e.feedId, feed, sources };
    });
    const host: FeedHost = { feeds: prepared.map(({ feed }) => serverContextOf(feed)) };
    await assertServedTogether(
      host,
      prepared.map(({ feed }) => feed),
    );
    const stop = new AbortController();
    const jobs = new Map(
      prepared.map(({ feedId, feed, sources }) => [
        feedId,
        new FeedJob(feed, stop.signal, () => sources.ready()),
      ]),
    );
    const running = await run({
      config: first.config,
      options,
      host,
      jobs: [...jobs.values()],
      stop,
      saveStart: async () => {
        for (const { feed } of prepared) await saveStart(feed);
        const kept = entries.filter((e) => !e.config.demo);
        if (kept.length > 0)
          await writeFeedDirs(
            nodeFiles,
            config.stateDir,
            new Map(kept.map((e) => [e.feedId, e.config.stateDir])),
          );
      },
      status: async (): Promise<FeedsStatus> => ({
        feeds: await Promise.all([...jobs.values()].map((job) => job.tracker.status())),
      }),
      closeSources: closeAll,
    });
    return {
      ...running,
      sweep(feedId, now) {
        const job = jobs.get(feedId);
        if (!job) throw new Error(`no feed ${feedId}`);
        return job.sweep(now);
      },
    };
  } catch (error) {
    await closeAll(waitMs);
    throw error;
  }
}
