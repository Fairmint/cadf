/**
 * Every methodology text the service was started with, kept by hash in the
 * state directory. A snapshot decided under one file and not finished (the ledger
 * was down) finishes only under that file, also after the next one was
 * deployed.
 */
import { join } from "node:path";
import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { errorText } from "../internal/util.js";
import { parseMethodology } from "../publisher/methodology.js";
import type { Methodology } from "../publisher/types.js";
import type { AlertLog } from "../runtime/alerts.js";
import { type FileOps, replaceFile } from "./files.js";

const NAME_RE = /^([0-9a-f]{64})\.json$/;

function directory(stateDir: string): string {
  return join(stateDir, "methodologies");
}

/** Keeps the canonical text of `methodology`; its file name is its hash, as items state it. */
export async function saveMethodology(
  ops: FileOps,
  stateDir: string,
  methodology: Methodology,
): Promise<string> {
  const text = canonicalize(methodology);
  const hash = sha256Hex(utf8(text));
  const file = join(directory(stateDir), `${hash}.json`);
  ops.makeDir(directory(stateDir));
  const kept = ops.read(file);
  if (kept === null || sha256Hex(kept) !== hash) await replaceFile(ops, file, text);
  else await ops.syncDir(directory(stateDir));
  return hash;
}

/** The kept methodology with this hash. Throws an error that names what is wrong with its file. */
export function readMethodology(ops: FileOps, stateDir: string, hash: string): Methodology {
  const file = join(directory(stateDir), `${hash}.json`);
  const body = ops.read(file);
  if (body === null) throw new Error(`${file} does not exist`);
  if (sha256Hex(body) !== hash) throw new Error(`${file} does not have the hash it is named for`);
  return parseMethodology(new TextDecoder().decode(body));
}

/**
 * The feed's kept methodologies other than `current`. A file that cannot be
 * used is left out with a warning: it matters only if a snapshot still waits for it.
 */
export function earlierMethodologies(
  ops: FileOps,
  stateDir: string,
  feedId: string,
  current: string,
  log: AlertLog,
): Methodology[] {
  const out: Methodology[] = [];
  for (const name of ops.list(directory(stateDir))) {
    const hash = NAME_RE.exec(name)?.[1];
    if (hash === undefined || hash === current) continue;
    try {
      const methodology = readMethodology(ops, stateDir, hash);
      if (methodology.feed_id === feedId) out.push(methodology);
    } catch (e) {
      log.warn("cadf kept methodology cannot be used", { reason: errorText(e) });
    }
  }
  return out;
}
