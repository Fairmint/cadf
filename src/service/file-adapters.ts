/**
 * Durable adapters for a single-instance publisher: the store in one JSON
 * file and the archive in one directory. They are the in-memory reference
 * adapters plus persistence, so every contract of `Store` and `ArchiveWriter`
 * holds as it does there. A publisher that runs several instances, or keeps
 * years of snapshots, writes a database-backed `Store` instead (see
 * docs/operating.md).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex, utf8 } from "../core/bytes.js";
import { MemoryStore, type MemoryStoreState } from "../publisher/memory.js";
import type {
  ArchiveWriter,
  SnapshotKey,
  StepName,
  StepOutputs,
  Store,
} from "../publisher/types.js";
import type { ArchiveReader } from "../server/sources.js";

/** Written beside the file and renamed over it, so a crash keeps the last complete state. */
function writeAtomically(file: string, body: string | Uint8Array): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, body);
  renameSync(tmp, file);
}

/**
 * A `MemoryStore` saved to `<dir>/store.json` after every write and loaded
 * from it on start. A write that returns has been saved, which the publisher
 * relies on: it reserves a log entry before it submits the declaration.
 *
 * A write that fails, in the store or in saving it, leaves the state as last
 * saved: the service retries a failed run on its next sweep, which must not
 * see a step or observer change that was never saved. Writes run one at a
 * time, so a rollback never undoes another write that was saved.
 */
export class FileStore extends MemoryStore {
  private readonly file: string;
  /** The state as last saved, to roll back to. */
  private saved: string;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "store.json");
    if (existsSync(this.file))
      this.restore(JSON.parse(readFileSync(this.file, "utf8")) as MemoryStoreState);
    this.saved = JSON.stringify(this.export());
  }

  private write<T>(change: () => Promise<T>): Promise<T> {
    const run = this.writes.then(async () => {
      try {
        const result = await change();
        const text = JSON.stringify(this.export());
        writeAtomically(this.file, text);
        this.saved = text;
        return result;
      } catch (error) {
        this.restore(JSON.parse(this.saved) as MemoryStoreState);
        throw error;
      }
    });
    this.writes = run.catch(() => {});
    return run;
  }

  override openSnapshot(...args: Parameters<Store["openSnapshot"]>) {
    return this.write(() => super.openSnapshot(...args));
  }

  override saveStep<S extends StepName>(
    key: SnapshotKey,
    step: S,
    output: StepOutputs[S],
  ): Promise<void> {
    return this.write(() => super.saveStep(key, step, output));
  }

  override discardCompute(key: SnapshotKey): Promise<void> {
    return this.write(() => super.discardCompute(key));
  }

  override appendLog(feedId: string, from: number, keys: readonly SnapshotKey[]) {
    return this.write(() => super.appendLog(feedId, from, keys));
  }

  override markArchived(feedId: string, contractIds: readonly string[]) {
    return this.write(() => super.markArchived(feedId, contractIds));
  }

  override saveObserverChange(...args: Parameters<Store["saveObserverChange"]>) {
    return this.write(() => super.saveObserverChange(...args));
  }
}

/**
 * An archive in `<dir>`, one file per object, never overwritten. The version
 * id is the first 32 hex characters of the body's SHA-256, as in
 * `MemoryArchive`. It reads back what it wrote, for the server.
 */
export class FileArchive implements ArchiveWriter, ArchiveReader {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  /**
   * Object keys contain `/`; one flat, encoded file name keeps every object
   * inside `dir`. A name over 200 bytes (a 128-character feed id and
   * methodology name make 278) would pass the usual 255-byte limit, so it is
   * named by the key's SHA-256 instead. Short names stay as they were, so
   * objects already on disk still read back.
   */
  private path(key: string): string {
    const name = encodeURIComponent(key);
    return join(this.dir, name.length <= 200 ? name : `sha256-${sha256Hex(utf8(key))}`);
  }

  async put(key: string, body: Uint8Array, _contentType: string): Promise<{ versionId: string }> {
    const file = this.path(key);
    const digest = sha256Hex(body);
    if (existsSync(file)) {
      if (sha256Hex(readFileSync(file)) !== digest)
        throw new Error(`archive object ${key} already exists`);
    } else {
      writeAtomically(file, body);
    }
    return { versionId: digest.slice(0, 32) };
  }

  async get(key: string): Promise<string | null> {
    const file = this.path(key);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }
}
