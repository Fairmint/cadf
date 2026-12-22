/**
 * A disk in memory for `FileOps`, which can stop at any operation and be read
 * again as a machine would after it: with what was in its caches (`killed`,
 * the process died), or only with what was synced (`power_cut`). Names are kept
 * as the system writes them, so a test may give "/state/x" on Windows too.
 */
import { dirname, normalize } from "node:path";
import type { FileOps } from "../../src/service/files.js";

export class CrashError extends Error {
  constructor() {
    super("the process stopped here");
    this.name = "CrashError";
  }
}

export type CrashKind = "killed" | "power_cut";

export class CrashFiles implements FileOps {
  /** Names as the process sees them. */
  private names: Map<string, Uint8Array>;
  /** Names as last synced. Bodies are synced by `create`, before any rename. */
  private durable: Map<string, Uint8Array>;
  private left: number;
  private dead = false;
  /** Operations that change the disk, so far. */
  operations = 0;
  /** Bytes written, so far. */
  written = 0;

  constructor(
    files: ReadonlyMap<string, Uint8Array> = new Map(),
    stopAfter = Infinity,
    durable: ReadonlyMap<string, Uint8Array> = files,
  ) {
    this.names = new Map(files);
    this.durable = new Map(durable);
    this.left = stopAfter;
  }

  /** The disk as the next process finds it, which may stop after `stopAfter` more operations. */
  restart(kind: CrashKind, stopAfter = Infinity): CrashFiles {
    this.dead = true;
    // What a killed process left unsynced can still be lost by a power cut after the restart.
    return new CrashFiles(kind === "killed" ? this.names : this.durable, stopAfter, this.durable);
  }

  get files(): ReadonlyMap<string, Uint8Array> {
    return this.names;
  }

  set(file: string, text: string): void {
    const name = normalize(file);
    const body = new TextEncoder().encode(text);
    this.names.set(name, body);
    this.durable.set(name, body);
  }

  private step(): void {
    if (this.dead) throw new CrashError();
    if (this.left === 0) {
      this.dead = true;
      throw new CrashError();
    }
    this.left--;
    this.operations++;
  }

  makeDir(): void {}

  list(dir: string): string[] {
    return [...this.names.keys()]
      .filter((f) => dirname(f) === normalize(dir))
      .map((f) => f.slice(dir.length + 1));
  }

  read(file: string): Uint8Array | null {
    return this.names.get(normalize(file)) ?? null;
  }

  async create(path: string, body: string | Uint8Array): Promise<void> {
    const file = normalize(path);
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    if (this.names.has(file)) throw new Error(`${file} exists`);
    try {
      this.step();
    } catch (e) {
      // Half of the file is there.
      this.names.set(file, bytes.slice(0, bytes.length >> 1));
      throw e;
    }
    this.written += bytes.length;
    this.names.set(file, bytes);
  }

  async rename(from: string, to: string): Promise<void> {
    this.step();
    const body = this.names.get(normalize(from));
    if (!body) throw new Error(`${from} does not exist`);
    this.names.delete(normalize(from));
    this.names.set(normalize(to), body);
  }

  async remove(file: string): Promise<void> {
    this.step();
    this.names.delete(normalize(file));
  }

  async syncDir(dir: string): Promise<void> {
    this.step();
    for (const map of [this.durable, this.names])
      for (const file of [...map.keys()])
        if (dirname(file) === normalize(dir)) {
          const body = this.names.get(file);
          if (body) this.durable.set(file, body);
          else this.durable.delete(file);
        }
  }
}
