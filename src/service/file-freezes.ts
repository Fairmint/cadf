/** The operator freezes of a single-instance publisher, in one file. Restricted. */
import { dirname } from "node:path";
import {
  type FreezeChange,
  type FreezeRecord,
  type FreezeStore,
  MemoryFreezeStore,
} from "../runtime/freeze.js";
import { type FileOps, nodeFiles, oneAtATime } from "./files.js";
import { readRecords, toSnake, writeJsonFile } from "./json-file.js";

const FORMAT = 1;

/**
 * A `MemoryFreezeStore` kept in `file`: `{ "format": 1, "records": [...] }`,
 * every version of every switch, oldest first. A record is never dropped or
 * edited: a day decided under a freeze can only be finished while the history
 * reproduces the methodology it was decided with (`methodologyWithHash`).
 * One process writes it.
 */
export class FileFreezeStore implements FreezeStore {
  private records: FreezeRecord[];
  private memory: MemoryFreezeStore;
  private readonly inTurn = oneAtATime();

  constructor(
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
    private readonly ops: FileOps = nodeFiles,
  ) {
    ops.makeDir(dirname(file));
    this.records = readRecords<FreezeRecord>(ops, file, FORMAT, "records");
    this.memory = new MemoryFreezeStore(now, this.records);
  }

  load(feedId: string, options?: { asOf?: Date }): Promise<FreezeRecord[]> {
    return this.memory.load(feedId, options);
  }

  history(feedId: string): Promise<FreezeRecord[]> {
    return this.memory.history(feedId);
  }

  /** Saved before `load` or `history` shows it. */
  record(change: FreezeChange): Promise<FreezeRecord> {
    return this.inTurn(async () => {
      const next = new MemoryFreezeStore(this.now, this.records);
      const record = await next.record(change);
      const records = [...this.records, record];
      await writeJsonFile(this.ops, this.file, { format: FORMAT, records: records.map(toSnake) });
      this.records = records;
      this.memory = next;
      return record;
    });
  }
}
