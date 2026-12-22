/**
 * The reference publisher service: one process that publishes a feed, or
 * several (`startFeeds`), on a schedule and serves them under one base URL. It
 * only wires what the packages already provide: the methodology file, the
 * operator's metric sources, the publisher and the feed job (`runJob`), the
 * Canton anchor (`CantonDeclarationLedger`) and the feed server
 * (`createFeedHandler`). `cadf serve` runs it from the environment (see
 * docs/publishing.md); a host that needs its own signer, store or alerts
 * passes them to `startService`.
 */
import type { ServiceConfig } from "./config.js";
import { prepareFeed, readFeedMethodology, saveStart, serverContextOf } from "./feed.js";
import { nodeFiles } from "./files.js";
import type { StartOptions } from "./options.js";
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
  loadModule,
  type SourcesModule,
  sourcesOf,
} from "./sources-module.js";
import { assertFeedIsAt, writeFeedDirs } from "./state-dir.js";

export type { RunningService } from "./process.js";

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
  const { log } = options;
  const clock = options.clock ?? { now: () => new Date() };
  const methodology = readFeedMethodology(config, log);
  const given = options.sources;
  const loaded: SourcesModule = given
    ? { build: async () => given, close: async () => {} }
    : sourcesOf(config.sourcesModule, await loadModule(config.sourcesModule), options.env);
  const close = (ms: number) => closeSources(loaded, config, log, ms);
  try {
    const from = given ? GIVEN : config.sourcesModule;
    const sources = assertSources(methodology, await loaded.build(), from);
    if (!config.demo) assertFeedIsAt(nodeFiles, config.stateDir, methodology.feed_id);
    const feed = await prepareFeed(config, options, clock, methodology, () => sources);
    const stop = new AbortController();
    const job = new FeedJob(feed, stop.signal);
    const running = await run({
      config,
      options,
      host: serverContextOf(feed),
      jobs: [job],
      stop,
      saveStart: async () => {
        await saveStart(feed);
        if (!config.demo) await writeFeedDirs(nodeFiles, config.stateDir);
      },
      status: () => job.tracker.status(),
      closeSources: close,
    });
    return { ...running, sweep: (now) => job.sweep(now) };
  } catch (error) {
    // Neither its own error nor its wait may hide why the start failed.
    await close(options.shutdownWaitMs ?? DEFAULT_SHUTDOWN_WAIT_MS);
    throw error;
  }
}
