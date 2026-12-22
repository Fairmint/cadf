/**
 * The state directory, for the service that owns it and for the operator
 * commands that read it. `service.json` says what the running service was
 * started with, so a command needs only the directory.
 */
import { join } from "node:path";
import { isoSeconds } from "../internal/time.js";
import { methodologyHash } from "../publisher/methodology.js";
import type { Methodology } from "../publisher/types.js";
import { type FileOps, nodeFiles } from "./files.js";
import { readStateFile, writeJsonFile } from "./json-file.js";
import { readMethodology } from "./methodologies.js";

const FORMAT = 1;

export function stateFiles(stateDir: string) {
  return {
    service: join(stateDir, "service.json"),
    freezes: join(stateDir, "freezes.json"),
    corrections: join(stateDir, "corrections.json"),
  };
}

/** What an operator command must know of the service. */
export interface ServiceFile {
  methodology: Methodology;
  sweepMinutes: number;
  /** False when the service's host keeps its own correction requests, freezes or snapshots. */
  takesCorrections: boolean;
  takesFreezes: boolean;
  fileStore: boolean;
}

export function writeServiceFile(
  ops: FileOps,
  stateDir: string,
  service: ServiceFile,
  now: Date,
): Promise<void> {
  return writeJsonFile(ops, stateFiles(stateDir).service, {
    format: FORMAT,
    feed_id: service.methodology.feed_id,
    methodology_sha256: methodologyHash(service.methodology),
    sweep_minutes: service.sweepMinutes,
    takes_corrections: service.takesCorrections,
    takes_freezes: service.takesFreezes,
    file_store: service.fileStore,
    started_at: isoSeconds(now),
  });
}

/** Describes the service that keeps its state in `stateDir`, or throws an error that names the file. */
export function readServiceFile(stateDir: string, ops: FileOps = nodeFiles): ServiceFile {
  const file = stateFiles(stateDir).service;
  const value = readStateFile(ops, file, FORMAT);
  if (value === null)
    throw new Error(
      `${file} does not exist: give the state directory of a \`cadf serve\` that was started (a demo run keeps none)`,
    );
  return {
    methodology: readMethodology(ops, stateDir, String(value.methodology_sha256)),
    sweepMinutes: Number(value.sweep_minutes),
    takesCorrections: value.takes_corrections === true,
    takesFreezes: value.takes_freezes === true,
    fileStore: value.file_store === true,
  };
}
