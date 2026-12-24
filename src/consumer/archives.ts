/**
 * The archives one sync reads: a few at a time, checked in order against
 * the feed's log, which is read again when a snapshot published meanwhile
 * shows a newer head (VERIFY.md "Check the log": "fetch both again").
 */
import type { DiscoveryFeed } from "../core/types.js";
import type { RecordedHead } from "../validate/log.js";
import { missesNewEntry, servedWithNewerHead } from "../validate/log.js";
import { type LogContext, type LogVerification, verifyLogAfter } from "./log.js";
import {
  type ArchiveRead,
  type ArchiveVerification,
  checkArchive,
  type MethodologyCache,
  readArchive,
  type VerifyContext,
} from "./verify.js";

/** Times one batch reads the log again, and one archive, for snapshots published meanwhile. */
const MAX_REFRESHES = 3;

/**
 * Runs `run` over `keys`, at most `limit` at once, and yields each result in
 * the order of `keys`. `run` must not reject.
 */
export async function* inOrder<K, V>(
  keys: readonly K[],
  limit: number,
  run: (key: K) => Promise<V>,
): AsyncGenerator<V> {
  const running: Promise<V>[] = [];
  let next = 0;
  while (next < keys.length || running.length > 0) {
    while (next < keys.length && running.length < limit)
      running.push(run(keys[next++] as (typeof keys)[number]));
    yield (await running.shift()) as V;
  }
}

export interface ArchiveReaderOptions extends LogContext {
  readonly feed: DiscoveryFeed;
  readonly methodologies: MethodologyCache;
  readonly profiles?: VerifyContext["profiles"];
  readonly concurrency: number;
  /** The items to bind to the archive of `asOf`. */
  readonly bind: (asOf: string) => readonly unknown[];
  readonly onLog: (log: LogVerification) => void;
  readonly onArchive: (archive: ArchiveVerification) => void;
}

/** An archive read, and how many entries the log had when it was asked for. */
interface TimedRead extends ArchiveRead {
  readonly logSize: number;
}

export class ArchiveReader {
  private refreshes = 0;
  /** The archives checked so far, by `as_of`, with the read each was checked from. */
  private readonly checked = new Map<string, TimedRead>();

  private constructor(
    private readonly options: ArchiveReaderOptions,
    /** The feed's log as last read. */
    public log: LogVerification,
    /** The logs this sync read, which every later one must extend (`verifyLogAfter`). */
    private readonly seen: RecordedHead[],
  ) {}

  /** Reads the log, which every archive is then checked against. */
  static async open(options: ArchiveReaderOptions): Promise<ArchiveReader> {
    const seen: RecordedHead[] = [];
    const log = await verifyLogAfter(options.feed, options, seen);
    options.onLog(log);
    return new ArchiveReader(options, log, seen);
  }

  /**
   * Reads and checks the archives of `asOfs`, in that order. When the log had
   * to be read again and gained a revision of a snapshot checked before, that
   * archive is read again too, so every archive checked serves every entry of
   * its `as_of` in `log`. Returns the last check of each archive this call read.
   */
  async check(asOfs: readonly string[]): Promise<ArchiveVerification[]> {
    const results = new Map<string, ArchiveVerification>();
    this.refreshes = 0;
    const { concurrency } = this.options;
    for await (const read of inOrder(asOfs, concurrency, (asOf) => this.read(asOf)))
      results.set(read.asOf, await this.checkOne(read));
    for (let round = 0; round < MAX_REFRESHES; round++) {
      const outdated = [...this.checked.values()].filter((r) => this.outdated(r));
      if (outdated.length === 0) break;
      for (const { asOf } of outdated)
        results.set(asOf, await this.checkOne(await this.read(asOf)));
    }
    return [...results.values()];
  }

  private async read(asOf: string): Promise<TimedRead> {
    const logSize = this.log.log?.size ?? 0;
    return { ...(await readArchive(this.options.feed, asOf, this.options)), logSize };
  }

  /** True when the log gained a revision of it after this read. */
  private outdated(read: TimedRead): boolean {
    const { log } = this.log;
    return (
      log !== null &&
      read.archive !== null &&
      missesNewEntry(log, read.logSize, read.asOf, read.archive.snapshots)
    );
  }

  private async checkOne(first: TimedRead): Promise<ArchiveVerification> {
    let read = first;
    for (let reads = 1; ; ) {
      const { log } = this.log;
      if (log && this.refreshes < MAX_REFRESHES && servedLater(read, log)) await this.refresh();
      else if (reads < MAX_REFRESHES && this.outdated(read)) {
        read = await this.read(read.asOf);
        reads++;
      } else break;
    }
    const { bind, profiles, ...options } = this.options;
    const archive = await checkArchive(this.options.feed, read, {
      ...options,
      ...(profiles ? { profiles } : {}),
      bind: bind(read.asOf),
      log: this.log.log,
    });
    this.checked.set(read.asOf, read);
    this.options.onArchive(archive);
    return archive;
  }

  /** Reads the log again; it must extend every one read before, as well as every recorded head. */
  private async refresh(): Promise<void> {
    this.refreshes++;
    this.log = await verifyLogAfter(this.options.feed, this.options, this.seen);
    this.options.onLog(this.log);
  }
}

function servedLater(read: ArchiveRead, log: NonNullable<LogVerification["log"]>): boolean {
  return read.archive?.snapshots.some((s) => servedWithNewerHead(s, log)) ?? false;
}
