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
import { sha256Hex } from "../core/bytes.js";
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
 */
export class FileStore extends MemoryStore {
  private readonly file: string;

  constructor(dir: string) {
    super();
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "store.json");
    if (existsSync(this.file))
      this.restore(JSON.parse(readFileSync(this.file, "utf8")) as MemoryStoreState);
  }

  private save(): void {
    writeAtomically(this.file, JSON.stringify(this.export()));
  }

  override async openSnapshot(...args: Parameters<Store["openSnapshot"]>) {
    const state = await super.openSnapshot(...args);
    this.save();
    return state;
  }

  override async saveStep<S extends StepName>(
    key: SnapshotKey,
    step: S,
    output: StepOutputs[S],
  ): Promise<void> {
    await super.saveStep(key, step, output);
    this.save();
  }

  override async discardCompute(key: SnapshotKey): Promise<void> {
    await super.discardCompute(key);
    this.save();
  }

  override async appendLog(feedId: string, from: number, keys: readonly SnapshotKey[]) {
    await super.appendLog(feedId, from, keys);
    this.save();
  }

  override async markArchived(feedId: string, contractIds: readonly string[]) {
    await super.markArchived(feedId, contractIds);
    this.save();
  }

  override async saveObserverChange(...args: Parameters<Store["saveObserverChange"]>) {
    await super.saveObserverChange(...args);
    this.save();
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

  /** Object keys contain `/`; one flat, encoded file name keeps every object inside `dir`. */
  private path(key: string): string {
    return join(this.dir, encodeURIComponent(key));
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
