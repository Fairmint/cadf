/** The parts of a service that keep something: in the state directory, or in memory for a demo. */
import { join } from "node:path";
import {
  type ArchiveWriter,
  type Clock,
  MemoryArchive,
  MemoryStore,
  type Methodology,
} from "../publisher/index.js";
import {
  type CorrectionQueue,
  type FreezeStore,
  MemoryCorrectionQueue,
  MemoryFreezeStore,
} from "../runtime/index.js";
import { type ArchiveReader, MemoryFeedReader } from "../server/index.js";
import { FileArchive, FileStore } from "./file-adapters.js";
import { FileCorrectionQueue } from "./file-corrections.js";
import { FileFreezeStore } from "./file-freezes.js";
import { nodeFiles } from "./files.js";
import { earlierMethodologies, saveMethodology } from "./methodologies.js";
import type { ServiceStorage, StartOptions } from "./options.js";
import { type RequestTargets, requestDir } from "./requests.js";
import { stateFiles } from "./state-dir.js";

export interface ServiceState {
  storage: ServiceStorage;
  archive: ArchiveWriter & ArchiveReader;
  corrections: CorrectionQueue;
  freezes: Pick<FreezeStore, "load" | "history">;
  /** Where operator requests are recorded; null when the service takes none. */
  requests: RequestTargets | null;
  /** The feed's earlier methodology files, under which a snapshot may still have to finish. */
  earlier: Methodology[];
}

export function memoryState(
  methodology: Methodology,
  clock: Clock,
  options: StartOptions,
): ServiceState {
  const store = new MemoryStore();
  const memory = new MemoryArchive();
  const now = () => clock.now();
  return {
    storage: options.storage ?? {
      store,
      reader: MemoryFeedReader.fromStore(store, methodology.feed_id),
    },
    archive: options.archive ?? {
      put: (k, b, t) => memory.put(k, b, t),
      get: async (k) => memory.text(k) ?? null,
    },
    corrections: options.corrections ?? new MemoryCorrectionQueue(methodology, now),
    freezes: options.freezes ?? new MemoryFreezeStore(now),
    requests: null,
    earlier: [],
  };
}

function fileStorage(stateDir: string, feedId: string): ServiceStorage {
  const store = new FileStore(stateDir);
  return { store, reader: MemoryFeedReader.fromStore(store, feedId) };
}

export async function fileState(
  stateDir: string,
  methodology: Methodology,
  clock: Clock,
  options: StartOptions,
): Promise<ServiceState> {
  const files = stateFiles(stateDir);
  const now = () => clock.now();
  const corrections = options.corrections
    ? null
    : new FileCorrectionQueue(files.corrections, methodology, now);
  const freezes = options.freezes ? null : new FileFreezeStore(files.freezes, now);
  // For its own name, which is in the directory above: those made in it below sync only theirs.
  nodeFiles.makeDir(stateDir);
  // Made here, so that the service can remove what another user files into it.
  nodeFiles.makeDir(requestDir(stateDir));
  const hash = await saveMethodology(nodeFiles, stateDir, methodology);
  return {
    storage: options.storage ?? fileStorage(stateDir, methodology.feed_id),
    archive: options.archive ?? new FileArchive(join(stateDir, "archive")),
    corrections: options.corrections ?? (corrections as FileCorrectionQueue),
    freezes: options.freezes ?? (freezes as FileFreezeStore),
    requests: { methodology, corrections, freezes },
    earlier: earlierMethodologies(nodeFiles, stateDir, methodology.feed_id, hash, options.log),
  };
}
