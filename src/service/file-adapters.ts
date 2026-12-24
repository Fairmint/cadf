/**
 * Durable adapters for a single-instance publisher: the store and the archive
 * as files in one directory. They are the in-memory reference adapters plus
 * persistence, so every contract of `Store` and `ArchiveWriter` holds as it
 * does there. A publisher that runs several instances writes a
 * database-backed `Store` instead (see docs/operating.md).
 */
import { dirname, join } from "node:path";
import { sha256Hex, utf8 } from "../core/bytes.js";
import { errorText, isRecord } from "../internal/util.js";
import { ArchiveConflictError, type CadfErrorCode } from "../publisher/errors.js";
import { MemoryStore, type MemoryStoreState, type StoreChange } from "../publisher/memory.js";
import type {
  ArchiveWriter,
  SnapshotKey,
  SnapshotState,
  StepName,
  StepOutputs,
  Store,
} from "../publisher/types.js";
import type { ArchiveReader } from "../server/sources.js";
import {
  type FileOps,
  isTemporary,
  nodeFiles,
  oneAtATime,
  replaceFile,
  settledOnce,
} from "./files.js";

/**
 * Another process wrote the store's files since this one last read them.
 * Nothing was written. The store read them again, so the next run continues
 * from what they hold; but stop the other process, because only one may write.
 */
export class StoreChangedError extends Error {
  readonly code: CadfErrorCode = "runs_overlapped";

  constructor(file: string) {
    super(`${file} was changed by another process; run one instance over a state directory`);
    this.name = "StoreChangedError";
  }
}

/** Everything of the store that is not a snapshot; small, and one file. */
interface StoreIndex extends Omit<MemoryStoreState, "snapshots"> {
  format: 2;
}

const FORMAT = 2;

function hashOf(body: Uint8Array | null): string | null {
  return body === null ? null : sha256Hex(body);
}

function textOf(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** The encoding keeps any key inside the directory, and the colons of `as_of` out of a Windows file name. */
function snapshotFileName(key: SnapshotKey): string {
  return `${encodeURIComponent(key.feed_id)}_${encodeURIComponent(key.as_of)}_r${key.revision}.json`;
}

/**
 * A `MemoryStore` kept in `<dir>/store`: one file per snapshot, and
 * `index.json` with the feed's log and what the ledger archived. A write that
 * returned is on the disk, which the publisher relies on: it reserves a log
 * entry before it submits the declaration.
 *
 * Every write replaces exactly one file, so a crash leaves the state before
 * the write or after it, never a mix. The files are written before the memory
 * changes: a write that fails is not seen by a reader or by a retry.
 *
 * One process at a time. Before each write the files are compared with what
 * this store last read or wrote; when another process changed them, the write
 * throws `StoreChangedError` and the store reads them again. Between that
 * comparison and the rename there is a moment (well under a millisecond, but on
 * Windows up to a second while another program has the file open) in
 * which another process's write to the same file is overwritten unseen, so
 * this finds a mistake; it does not make two instances safe.
 *
 * A `store.json` of an earlier version is read when there is no `store`
 * directory yet, and written in the new form at the first write. The old file
 * stays and is not read again.
 */
export class FileStore extends MemoryStore {
  private readonly dir: string;
  private readonly snapshotDir: string;
  private readonly index: string;
  private readonly oldFile: string;
  /** The SHA-256 of each file as last read or written; absent for a file that is not there. */
  private readonly known = new Map<string, string>();
  /** False until the directory holds an index. */
  private ready = false;
  /** Makes sure that what `load` read is on the disk. A run may go on from it, or skip it, only then. */
  private settle: () => Promise<void> = async () => {};
  /** One write at a time: each is checked against the memory, then saved, then made there. */
  private readonly inTurn = oneAtATime();

  constructor(
    dir: string,
    private readonly ops: FileOps = nodeFiles,
  ) {
    super();
    this.dir = join(dir, "store");
    this.snapshotDir = join(this.dir, "snapshots");
    this.index = join(this.dir, "index.json");
    this.oldFile = join(dir, "store.json");
    ops.makeDir(this.snapshotDir);
    this.load();
  }

  /* ---------------------------------------------------------------- */
  /* Reading                                                           */
  /* ---------------------------------------------------------------- */

  private readJson(file: string, body: Uint8Array): unknown {
    try {
      return JSON.parse(new TextDecoder().decode(body));
    } catch (e) {
      throw new Error(`${file} is not JSON (${errorText(e)}); restore it from a backup`);
    }
  }

  private readSnapshots(known: Map<string, string>): SnapshotState[] {
    const snapshots: SnapshotState[] = [];
    for (const name of this.ops.list(this.snapshotDir)) {
      if (isTemporary(name) || !name.endsWith(".json")) continue;
      const file = join(this.snapshotDir, name);
      const body = this.ops.read(file);
      if (body === null) continue;
      const state = this.readJson(file, body) as SnapshotState;
      if (!isRecord(state?.key) || snapshotFileName(state.key) !== name)
        throw new Error(`${file} does not hold the snapshot it is named for`);
      known.set(file, sha256Hex(body));
      snapshots.push(state);
    }
    return snapshots;
  }

  /** Reads the whole state from the files. Leaves the memory as it was when that fails. */
  private load(): void {
    const known = new Map<string, string>();
    // The index first: a snapshot is written before the index names it, so a command that
    // reads while the service writes finds every snapshot the index has.
    const body = this.ops.read(this.index);
    if (body !== null) known.set(this.index, sha256Hex(body));
    const snapshots = this.readSnapshots(known);
    this.restore(body === null ? this.withoutIndex(snapshots) : this.withIndex(snapshots, body));
    this.known.clear();
    for (const [file, hash] of known) this.known.set(file, hash);
    this.ready = body !== null;
    this.settle = settledOnce(this.ops, this.snapshotDir, this.dir, dirname(this.dir));
  }

  private withIndex(snapshots: SnapshotState[], body: Uint8Array): MemoryStoreState {
    const index = this.readJson(this.index, body) as StoreIndex;
    if (index?.format !== FORMAT)
      throw new Error(`${this.index} has format ${index?.format}; this version reads ${FORMAT}`);
    if (
      !isRecord(index.logs) ||
      !Array.isArray(index.archived) ||
      !isRecord(index.observer_changes)
    )
      throw new Error(
        `${this.index} has no logs, archived or observer_changes; restore it from a backup`,
      );
    // A snapshot the log does not name is fine: it is written before its log entry.
    const ids = new Set(snapshots.map((s) => `${s.key.feed_id}|${s.key.as_of}|${s.key.revision}`));
    const lost = Object.values(index.logs)
      .flat()
      .find((id) => !ids.has(id));
    if (lost !== undefined)
      throw new Error(
        `${this.index} names snapshot ${lost}, which has no file in ${this.snapshotDir}; restore the directory from a backup`,
      );
    const { format: _format, ...rest } = index;
    return { snapshots, ...rest };
  }

  /**
   * No index: a new store, or one of an earlier version whose move to this
   * form was not finished. Snapshots `store.json` does not hold mean neither,
   * but an index that was lost, and starting from the older file would forget
   * what the ledger already holds. Nor is it a new store when this one read or wrote
   * files here before: the directory was moved, or its volume is away.
   */
  private withoutIndex(snapshots: SnapshotState[]): MemoryStoreState {
    const body = this.ops.read(this.oldFile);
    const old = body && (this.readJson(this.oldFile, body) as MemoryStoreState);
    const gone = this.ready || (!old && this.export().snapshots.length > 0);
    const held = new Set((old?.snapshots ?? []).map(textOf));
    if (gone || snapshots.some((s) => !held.has(textOf(s))))
      throw new Error(`${this.index} is missing; restore it from a backup`);
    return old ?? { snapshots: [], logs: {}, archived: [] };
  }

  /* ---------------------------------------------------------------- */
  /* Writing                                                           */
  /* ---------------------------------------------------------------- */

  private indexText(change: StoreChange = {}): string {
    const { snapshots: _snapshots, ...rest } = this.export();
    const { log, archived, observer_changes: observers } = change;
    if (log) rest.logs[log.feed_id] = log.ids;
    if (archived) rest.archived.push(...archived);
    if (observers)
      rest.observer_changes = { ...rest.observer_changes, [observers.id]: observers.changes };
    return textOf({ format: FORMAT, ...rest } satisfies StoreIndex);
  }

  /** Throws unless the index and `file` are as this store last saw them. */
  private assertUnchanged(file: string): void {
    for (const f of new Set([this.index, file]))
      if (hashOf(this.ops.read(f)) !== (this.known.get(f) ?? null)) throw new StoreChangedError(f);
  }

  private async replace(file: string, text: string): Promise<void> {
    await replaceFile(this.ops, file, text, () => this.assertUnchanged(file));
    this.known.set(file, sha256Hex(utf8(text)));
  }

  /** Before the first write to a directory with no index: moves an earlier `store.json`, index last. */
  private async prepare(): Promise<void> {
    if (this.ready) return;
    for (const state of this.export().snapshots) await this.saveSnapshot(state);
    await this.replace(this.index, this.indexText());
    this.ready = true;
  }

  private saveSnapshot(state: SnapshotState): Promise<void> {
    return this.replace(join(this.snapshotDir, snapshotFileName(state.key)), textOf(state));
  }

  private async save(change: StoreChange): Promise<void> {
    await this.settle();
    await this.prepare();
    // A change is a snapshot or a part of the index, never both, so one rename makes it.
    if (change.snapshot) await this.saveSnapshot(change.snapshot);
    else await this.replace(this.index, this.indexText(change));
  }

  protected override async write(change: StoreChange): Promise<void> {
    try {
      await this.save(change);
    } catch (error) {
      // A write that failed late may be on the disk, and another process's is: the files decide.
      try {
        this.load();
      } catch {
        // They cannot be read now; the memory still holds the last state that was saved.
      }
      throw error;
    }
    super.write(change);
  }

  /** A caller that finds a snapshot done here writes that down elsewhere, or does not run it again. */
  override async loadSnapshot(key: SnapshotKey) {
    await this.settle();
    return super.loadSnapshot(key);
  }

  override async listSnapshots(...args: Parameters<Store["listSnapshots"]>) {
    await this.settle();
    return super.listSnapshots(...args);
  }

  /** Every run and every resumed one starts here, and goes on from the steps that were saved. */
  override openSnapshot(...args: Parameters<Store["openSnapshot"]>) {
    return this.inTurn(async () => {
      await this.settle();
      return super.openSnapshot(...args);
    });
  }

  override saveStep<S extends StepName>(
    key: SnapshotKey,
    step: S,
    output: StepOutputs[S],
  ): Promise<void> {
    return this.inTurn(() => super.saveStep(key, step, output));
  }

  override discardCompute(key: SnapshotKey): Promise<void> {
    return this.inTurn(() => super.discardCompute(key));
  }

  override appendLog(feedId: string, from: number, keys: readonly SnapshotKey[]) {
    return this.inTurn(() => super.appendLog(feedId, from, keys));
  }

  override markArchived(feedId: string, contractIds: readonly string[]) {
    return this.inTurn(() => super.markArchived(feedId, contractIds));
  }

  override saveObserverChange(...args: Parameters<Store["saveObserverChange"]>) {
    return this.inTurn(() => super.saveObserverChange(...args));
  }
}

/**
 * An archive in `<dir>`, one file per object, never overwritten. The version
 * id is the first 32 hex characters of the body's SHA-256, as in
 * `MemoryArchive`. It reads back what it wrote, for the server.
 */
export class FileArchive implements ArchiveWriter, ArchiveReader {
  private readonly inTurn = oneAtATime();

  constructor(
    private readonly dir: string,
    private readonly ops: FileOps = nodeFiles,
  ) {
    ops.makeDir(dir);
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

  /**
   * An empty file is a write that a power cut interrupted, in a version that
   * did not sync: no object is empty, so it is absent and written again.
   */
  private read(file: string): Uint8Array | null {
    const body = this.ops.read(file);
    return body?.length ? body : null;
  }

  put(key: string, body: Uint8Array, _contentType: string): Promise<{ versionId: string }> {
    return this.inTurn(async () => {
      const file = this.path(key);
      const digest = sha256Hex(body);
      const existing = this.read(file);
      if (existing === null) await replaceFile(this.ops, file, body);
      else if (sha256Hex(existing) !== digest) throw new ArchiveConflictError(key, file);
      // An earlier `put` may have failed, or been killed, before the name was on the disk.
      else await this.ops.syncDir(this.dir);
      return { versionId: digest.slice(0, 32) };
    });
  }

  async get(key: string): Promise<string | null> {
    const body = this.read(this.path(key));
    return body && new TextDecoder().decode(body);
  }
}
