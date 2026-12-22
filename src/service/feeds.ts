/**
 * The service with several feeds under one base URL: `cadf serve` with
 * `CADF_FEEDS`. Each feed is prepared and run as the feed of `startService`
 * is; this adds only what they share and what must not clash.
 */
import { resolve } from "node:path";
import { Pending } from "../internal/pending.js";
import { errorText } from "../internal/util.js";
import { datesToFinish } from "../publisher/guards.js";
import {
  type Methodology,
  type MetricSourceRegistry,
  methodologyHash,
  type SnapshotKey,
} from "../publisher/index.js";
import { seriesKey } from "../rules/engine.js";
import { isFrozenName } from "../runtime/freeze.js";
import { type AlertLog, errorLogFields, type JobResult } from "../runtime/index.js";
import { discoveryResponse, type FeedHost } from "../server/index.js";
import { DEFAULT_SOURCE_TIMEOUT_SECONDS } from "./config.js";
import { type Feed, prepareFeed, readFeedMethodology, saveStart, serverContextOf } from "./feed.js";
import {
  type FeedProblem,
  type FeedsConfig,
  feedsProblems,
  freezeProblem,
  problemText,
} from "./feeds-config.js";
import { nodeFiles } from "./files.js";
import type { FeedsOptions, StartOptions } from "./options.js";
import {
  closeSources,
  DEFAULT_SHUTDOWN_WAIT_MS,
  FeedJob,
  type RunningService,
  run,
  statusReader,
  warnOfMissed,
} from "./process.js";
import {
  assertSources,
  GIVEN,
  loadModule,
  type ReopenedSources,
  reopenedSources,
  SourcesUnavailableError,
} from "./sources-module.js";
import { feedStateDirs, writeFeedDirs } from "./state-dir.js";
import type { FeedsStatus } from "./status.js";
import { endsWithin } from "./sweeper.js";

export interface RunningFeeds extends Omit<RunningService, "sweep"> {
  /** Runs one feed's job once, now, as `RunningService.sweep`. */
  sweep(feedId: string, now?: Date): Promise<JobResult | null>;
}

/** How long a start waits for a sources factory, at most; then the feed is served, and its first run waits on. */
const SOURCES_START_WAIT_MS = 10_000;

/** How often a start that waits for a feed's storage or signer says so. */
const START_WAITS_MS = 60_000;

/** How long a call of a sources factory that failed waits for the `close` after it, at most; then the run fails. */
const FAILED_SOURCES_CLOSE_MS = 5_000;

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

/**
 * `asked`, and every minute that it takes an error in the log: nothing is
 * served before it ends. The start does not fail, because a long history, a
 * slow database and one that never answers look the same from here, and a feed
 * that needs that long would then never start.
 */
async function answered<T>(asked: Promise<T>, log: AlertLog): Promise<T> {
  let seconds = 0;
  while (!(await endsWithin(asked, START_WAITS_MS))) {
    seconds += START_WAITS_MS / 1000;
    log.error("cadf start still waits for the storage or the signer of a feed", { seconds });
  }
  return asked;
}

/** The sources of one feed, which may not be there yet. */
export class FeedSources {
  private registry: MetricSourceRegistry | null = null;
  /** The attempt that runs. Every run waits for this one: a factory that never ends gathers none. */
  private opening: Pending<MetricSourceRegistry> | null = null;

  constructor(
    private readonly methodology: Methodology,
    private readonly from: string,
    private readonly module: Pick<ReopenedSources, "open">,
    private readonly timeoutMs: number,
  ) {}

  /** Opens them, unless that was done. */
  async ready(waitMs = this.timeoutMs): Promise<void> {
    if (this.registry) return;
    this.opening ??= new Pending(
      this.module.open().finally(() => {
        this.opening = null;
      }),
    );
    const opened = this.opening;
    if (waitMs > 0 && !(await opened.endsWithin(waitMs)))
      throw new SourcesUnavailableError(this.from);
    this.registry = assertSources(this.methodology, await opened.promise, this.from);
  }

  current(): MetricSourceRegistry {
    if (!this.registry) throw new SourcesUnavailableError(this.from);
    return this.registry;
  }
}

/** How many snapshots are read at once, at most. */
const SNAPSHOT_READS = 10;

/**
 * The first day of the feed that was decided: the earliest of `known`, days
 * that were, or one before them. A day that is not in the log may be before all
 * that are, and before a feed start that was moved past it. So this goes back
 * release by release, also in the series that only an earlier file has.
 */
async function firstDecidedDate(
  { methodology, state }: Feed,
  known: readonly string[],
): Promise<string> {
  const files = [methodology, ...state.earlier];
  const series = new Set(files.flatMap((file) => file.metrics.map(seriesKey)));
  let first = known.reduce((a, b) => (b < a ? b : a));
  for (;;) {
    const from = first;
    for (const key of series) {
      const last = await state.storage.store.loadPreviousRelease(methodology.feed_id, key, from);
      if (last && last.date < first) first = last.date;
    }
    if (first === from) return first;
  }
}

/**
 * The methodology names that items of the feed cite, those of a day or a
 * correction that is decided and not published included. What is published
 * cites a methodology with a published hash, and most of those are files the
 * state keeps. Only for another hash (a freeze, or a file of version 0.14 or
 * earlier) are the snapshots read, newest first, until each has a name. What is
 * not published has no published hash, so those snapshots are read in any case.
 * One is not found: a correction that is not in the log, and whose request failed.
 */
async function citedNames(feed: Feed): Promise<Set<string>> {
  const { methodology, state } = feed;
  const { feed_id } = methodology;
  const { store, reader } = state.storage;
  const names = new Set<string>();
  const unnamed = new Set(await reader.methodologyHashes(feed_id));
  for (const file of [methodology, ...state.earlier])
    if (unnamed.delete(methodologyHash(file))) names.add(file.name);
  const readName = async (key: SnapshotKey): Promise<void> => {
    const snapshot = await store.loadSnapshot(key);
    const url = snapshot?.decide?.items[0]?.evidence.methodology;
    if (url === undefined) return;
    names.add(url.slice(url.lastIndexOf("/") + 1));
    unnamed.delete(snapshot?.compute?.methodology_sha256 ?? "");
  };
  const readNames = async (keys: readonly SnapshotKey[], more = () => true): Promise<void> => {
    for (let at = 0; at < keys.length && more(); at += SNAPSHOT_READS)
      await Promise.all(keys.slice(at, at + SNAPSHOT_READS).map(readName));
  };
  const log = (await store.loadLog(feed_id)).map((r) => r.key).reverse();
  // Every such day, not only the latest or those since the feed start: versions before 0.16 went past one.
  const latest = await store.latestDecidedDate(feed_id);
  if (latest !== null) {
    const from = await firstDecidedDate(feed, [latest, ...log.map(({ date }) => date)]);
    const days = await datesToFinish(store, feed_id, from, latest);
    await readNames(days.map((date) => ({ feed_id, date, revision: 1 })));
  }
  const corrections = await state.corrections.running();
  await readNames(
    corrections.flatMap(({ date, revision }) =>
      revision === undefined ? [] : [{ feed_id, date, revision }],
    ),
  );
  // One in the log is still to be published when no request runs it any more.
  await readNames(log.filter(({ revision }) => revision > 1));
  await readNames(log, () => unnamed.size > 0);
  return names;
}

/**
 * The names that `/methodology/<name>` would have to answer with the
 * methodologies of two feeds because items of one cite them: now, once a day
 * that is not finished is published, or after an operator freeze of the other.
 * Items cite them for good, so this is told before any day is decided. A name
 * that a feed only had, and that none of its items cite, is free. `feedsProblems`
 * compared the names that the feeds have now.
 */
async function nameProblems(feeds: readonly Feed[]): Promise<FeedProblem[]> {
  if (feeds.length < 2) return [];
  const cited: Set<string>[] = [];
  // In turn, so that the bound on the reads holds for all of them: they may share a database.
  for (const feed of feeds) cited.push(await answered(citedNames(feed), feed.options.log));
  const problems: FeedProblem[] = [];
  for (const [i, feed] of feeds.entries())
    for (const [j, other] of feeds.entries()) {
      if (i === j) continue;
      const { feed_id: feedId, name } = feed.methodology;
      const { feed_id: otherId } = other.methodology;
      const [own, others] = [cited[i] as Set<string>, cited[j] as Set<string>];
      const add = (text: string) => problems.push({ feedId, text });
      if (others.has(name) && !own.has(name))
        add(
          `its methodology has the name ${name}, which feed ${otherId} had before; /methodology/<name> serves one, so give it another`,
        );
      // Freezes never give two files with different names one name: either the names still differ
      // before the suffix, or the hash covers the whole of the one that was cut. So a name that a
      // freeze gave the other feed is safe, unless it could be of a file with this feed's name.
      const files = [other.methodology, ...other.state.earlier].map((m) => m.name);
      const isTheirs = (taken: string) =>
        !files.includes(taken) &&
        !files.includes(name) &&
        files.some((file) => isFrozenName(file, taken));
      for (const taken of others)
        if (isFrozenName(name, taken) && !isTheirs(taken))
          problems.push(freezeProblem(feedId, taken, otherId));
      for (const both of i < j ? own : [])
        if (others.has(both))
          add(
            `items of it and of feed ${otherId} both cite the methodology name ${both}; /methodology/<name> serves one, so they cannot share a base URL`,
          );
    }
  return problems;
}

/**
 * The key ids of which two feeds would come to serve different entries.
 * Discovery has one entry for a key id. An entry that is configured stays as it
 * is, so any feeds may list the same one, and `discoveryResponse` compares
 * them. The entry of a key that its feed signs with and does not list is made
 * from the feed's state (`signingKeys`): its `valid_from` changes at the first
 * publication. So that key id must be in no other feed, also when the entries
 * are the same now.
 */
function keyProblems(feeds: readonly Feed[]): FeedProblem[] {
  const idsOf = ({ configuredKeys }: Feed) => configuredKeys.map((k) => k.key_id);
  return feeds.flatMap((feed) => {
    const { keyId } = feed.active;
    if (idsOf(feed).includes(keyId)) return [];
    return feeds
      .filter((f) => f !== feed && [f.active.keyId, ...idsOf(f)].includes(keyId))
      .map(({ methodology }) => ({
        feedId: feed.methodology.feed_id,
        text: `it signs under the key id ${keyId}, which feed ${methodology.feed_id} has too. Discovery has one entry for a key id, and this feed's changes with its first publication. Give each feed a key id of its own (signingKeyIdFor), take this one out of the keys listed for feed ${methodology.feed_id}, or list the same entry for it in both feeds`,
      }));
  });
}

/**
 * Waits until the storage of every feed has told what discovery says of it, so
 * that the log names the one that does not. What is wrong with an answer, the
 * check of all feeds together finds.
 */
async function storagesAnswer(host: FeedHost, feeds: readonly Feed[]): Promise<void> {
  await Promise.all(
    host.feeds.map((context, i) =>
      answered(
        discoveryResponse({ feeds: [context] }).catch(() => null),
        (feeds[i] as Feed).options.log,
      ),
    ),
  );
}

/** Throws when the routes would answer 503 for these feeds together, now or later. */
async function assertServedTogether(
  host: FeedHost,
  feeds: readonly Feed[],
  log: AlertLog,
): Promise<void> {
  await storagesAnswer(host, feeds);
  throwFeedProblems([...keyProblems(feeds), ...(await nameProblems(feeds))]);
  await answered(discoveryResponse(host), log);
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

  // Before anything is written, and also for a host that made `config` itself.
  const kept = entries.filter((e) => !e.config.demo);
  feedStateDirs(config.stateDir, new Map(kept.map((e) => [e.feedId, resolve(e.config.stateDir)])));

  // Two feeds may name one module: it is one, and its `close` ends what both use.
  const modules = new Map<object, { module: ReopenedSources; log: AlertLog }>();
  const moduleOf = async (file: string, moduleLog: AlertLog): Promise<ReopenedSources> => {
    const mod = await loadModule(file);
    const known = modules.get(mod);
    if (known) return known.module;
    const closeFailed = (close: () => Promise<void>) =>
      closeSources(
        { close },
        first.config,
        moduleLog,
        FAILED_SOURCES_CLOSE_MS,
        "cadf sources module still closes after a failed call; its factory is not called before that ends",
      );
    const module = reopenedSources(file, mod, options.env, closeFailed);
    modules.set(mod, { module, log: moduleLog });
    return module;
  };
  const closeAll = async (ms: number): Promise<void> => {
    await Promise.all(
      [...modules.values()].map(({ module, log: moduleLog }) =>
        closeSources(module, first.config, moduleLog, ms),
      ),
    );
  };

  try {
    const prepare = async (e: (typeof entries)[number]) => {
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
      const feed = await answered(
        prepareFeed(e.config, e.options, clock, methodology, () => sources.current()),
        e.options.log,
      );
      return { feedId: e.feedId, feed, sources };
    };
    const prepared = await forEachFeed(entries, (e) =>
      prepare(e).catch((error: unknown) => {
        // The start says why once every feed was asked, and one of the others may take long.
        const errorDetail = e.config.logErrorDetail === true;
        e.options.log.error("cadf feed cannot start, so none will", {
          ...errorLogFields(error, { errorDetail }),
        });
        throw error;
      }),
    );
    const host: FeedHost = {
      feeds: prepared.map(({ feed }) => ({
        ...serverContextOf(feed),
        onRepeated: warnOfMissed(
          feed.options.log,
          "cadf discovery repeats what the storage said last",
        ),
      })),
    };
    await assertServedTogether(
      host,
      prepared.map(({ feed }) => feed),
      log,
    );
    const stop = new AbortController();
    const jobs = new Map(
      prepared.map(({ feedId, feed, sources }) => [
        feedId,
        new FeedJob(feed, stop.signal, () => sources.ready(), statusReader(feed)),
      ]),
    );
    const status = async (): Promise<FeedsStatus> => ({
      feeds: await Promise.all([...jobs.values()].map((job) => job.tracker.status())),
    });
    // Asked once now, so that later there is something to repeat for a feed whose storage fails.
    // Not waited for: a storage that cannot tell this must not hold up or stop the start.
    status().catch(() => {});
    const running = await run({
      config: first.config,
      options,
      host,
      jobs: [...jobs.values()],
      stop,
      saveStart: async () => {
        for (const { feed } of prepared) await saveStart(feed);
        if (kept.length > 0)
          await writeFeedDirs(
            nodeFiles,
            config.stateDir,
            new Map(kept.map((e) => [e.feedId, e.config.stateDir])),
          );
      },
      status,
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
