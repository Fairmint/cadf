/** The correction requests of a single-instance publisher, in one file. Restricted. */
import { dirname } from "node:path";
import type { Methodology } from "../publisher/types.js";
import {
  type CorrectionRequest,
  MemoryCorrectionQueue,
  type NewCorrectionRequest,
} from "../runtime/corrections.js";
import type { CorrectionQueue, CorrectionTask } from "../runtime/run.js";
import { type FileOps, nodeFiles, oneAtATime, settledOnce } from "./files.js";
import { readRecords, toSnake, writeJsonFile } from "./json-file.js";

const FORMAT = 1;

/** Every request in `file`, oldest first, for a person or a tool that only reads. */
export function readCorrections(file: string, ops: FileOps = nodeFiles): CorrectionRequest[] {
  return readRecords<CorrectionRequest>(ops, file, FORMAT, "requests").map((r) => ({
    ...r,
    withdraw: r.withdraw === true,
  }));
}

/**
 * A `MemoryCorrectionQueue` kept in `file`: `{ "format": 1, "requests": [...] }`,
 * oldest first, with who asked, why, and what became of it. Every change is
 * saved before it counts, the revision a correction runs as included, so a
 * process that stopped finishes that revision and never publishes a second
 * one for the request. One process writes it.
 */
export class FileCorrectionQueue implements CorrectionQueue {
  private queue: MemoryCorrectionQueue;
  private readonly inTurn = oneAtATime();
  /** A correction resumes as the revision its record names, so the record is on the disk first. */
  private readonly settle: () => Promise<void>;

  constructor(
    private readonly file: string,
    private readonly methodology: Methodology,
    private readonly now: () => Date = () => new Date(),
    private readonly ops: FileOps = nodeFiles,
  ) {
    ops.makeDir(dirname(file));
    this.settle = settledOnce(ops, dirname(file));
    this.queue = this.queueOf(readCorrections(file, ops));
  }

  private queueOf(records: readonly CorrectionRequest[]): MemoryCorrectionQueue {
    return new MemoryCorrectionQueue(this.methodology, this.now, records);
  }

  /** Runs `change` on a copy, saves the copy when it differs, and then uses it. */
  private change<T>(change: (queue: MemoryCorrectionQueue) => Promise<T>): Promise<T> {
    return this.inTurn(async () => {
      await this.settle();
      const before = await this.queue.list();
      const next = this.queueOf(before);
      const result = await change(next);
      await this.save(before, await next.list());
      return result;
    });
  }

  private async save(before: CorrectionRequest[], after: CorrectionRequest[]): Promise<void> {
    if (JSON.stringify(after) === JSON.stringify(before)) return;
    await writeJsonFile(this.ops, this.file, { format: FORMAT, requests: after.map(toSnake) });
    this.queue = this.queueOf(after);
  }

  /**
   * Files a request, as `MemoryCorrectionQueue.request` does. With `id` it
   * gets that id, and a request already filed under it is returned as it
   * stands, so filing the same one twice makes one correction.
   */
  request(request: NewCorrectionRequest, id?: string): Promise<CorrectionRequest> {
    return this.inTurn(async () => {
      await this.settle();
      const before = await this.queue.list();
      const filed = before.find((r) => r.id === id);
      if (filed) return filed;
      const created = await this.queueOf(before).request(request);
      const record = { ...created, ...(id === undefined ? {} : { id }) };
      await this.save(before, [...before, record]);
      return record;
    });
  }

  /** Withdraws a request the job has not claimed. */
  cancel(id: string, cancelledBy: string): Promise<CorrectionRequest> {
    return this.change((q) => q.cancel(id, cancelledBy));
  }

  /** Every request, oldest first. */
  list(): Promise<CorrectionRequest[]> {
    return this.queue.list();
  }

  async running(): Promise<CorrectionTask[]> {
    await this.settle();
    return this.queue.running();
  }

  claim(): Promise<CorrectionTask | null> {
    return this.change((q) => q.claim());
  }

  assign(id: string, revision: number): Promise<void> {
    return this.change((q) => q.assign(id, revision));
  }

  complete(id: string, revision: number): Promise<void> {
    return this.change((q) => q.complete(id, revision));
  }

  fail(id: string, error: string): Promise<void> {
    return this.change((q) => q.fail(id, error));
  }
}
