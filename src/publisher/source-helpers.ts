/**
 * A kit for writing metric sources.
 *
 * Every source returns the true value at an exclusive cutoff (the start of
 * the day after the value date, UTC) and the hashes of what it read, so a
 * reviewer with record access can recompute the value from the same inputs.
 * These helpers read `source_params` strictly, so a typo in the methodology
 * fails loudly, and give the job two error classes to tell a day that is not
 * ready yet from one that can never be computed.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { type CadfJson, canonicalize } from "../core/canonical-json.js";
import type { InputHash, MetricSource } from "./types.js";

/** One source parameter bag, as the methodology file gives it. */
export type SourceParams = { [key: string]: CadfJson };

/** Hash of an input: SHA-256 over the RFC 8785 canonical JSON of what was read. */
export function hashInput(input: string, data: CadfJson): InputHash {
  return { input, sha256: sha256Hex(utf8(canonicalize(data))) };
}

/** The cutoff as RFC 3339 UTC with no fractional seconds (`2026-12-02T00:00:00Z`). */
export function cutoffIso(cutoff: Date): string {
  return `${cutoff.toISOString().slice(0, 19)}Z`;
}

/** A string parameter with a fixed set of values; the first is the default when it is absent. */
export function enumParam<T extends string>(
  params: SourceParams,
  name: string,
  allowed: readonly [T, ...T[]],
): T {
  const raw = params[name];
  if (raw === undefined) return allowed[0];
  if (typeof raw === "string" && (allowed as readonly string[]).includes(raw)) return raw as T;
  throw new Error(`source_params.${name} must be one of ${allowed.join(", ")}`);
}

/** A list-of-strings parameter (absent: the default). */
export function stringListParam(params: SourceParams, name: string, fallback: string[]): string[] {
  const raw = params[name];
  if (raw === undefined) return fallback;
  if (Array.isArray(raw) && raw.every((x) => typeof x === "string")) return raw as string[];
  throw new Error(`source_params.${name} must be a list of strings`);
}

/** Refuses parameters a source does not know, so a typo in the methodology fails loudly. */
export function onlyParams(params: SourceParams, known: readonly string[], source: string): void {
  for (const name of Object.keys(params)) {
    if (!known.includes(name)) throw new Error(`${source}: unknown source_params.${name}`);
  }
}

/** A parameter the source cannot do without. */
export function requiredParam(params: SourceParams, name: string, source: string): CadfJson {
  const raw = params[name];
  if (raw === undefined) throw new Error(`${source}: source_params.${name} is required`);
  return raw;
}

/**
 * A whole-number parameter, written as a decimal string (CADF documents
 * carry no JSON numbers), from `min` to `max` inclusive. Absent: `fallback`,
 * or an error when there is none.
 */
export function boundedIntParam(
  params: SourceParams,
  name: string,
  options: { min: number; max: number; fallback?: number; unit?: string },
): number {
  const raw = params[name];
  if (raw === undefined && options.fallback !== undefined) return options.fallback;
  const n = typeof raw === "string" && /^(0|[1-9][0-9]{0,14})$/.test(raw) ? Number(raw) : NaN;
  if (Number.isSafeInteger(n) && n >= options.min && n <= options.max) return n;
  const unit = options.unit ? ` of ${options.unit}` : "";
  throw new Error(
    `source_params.${name} must be a whole number${unit}, ${options.min} to ${options.max}`,
  );
}

/**
 * A source built on first use, for one whose connection or configuration
 * only some methodologies need. The load is shared by concurrent calls; a
 * failed load is forgotten, so the next call tries again.
 */
export function lazySource(load: () => Promise<MetricSource>): MetricSource {
  let source: Promise<MetricSource> | undefined;
  return {
    async compute(metricKey, cutoff, params) {
      source ??= load().catch((error: unknown) => {
        source = undefined;
        throw error;
      });
      return (await source).compute(metricKey, cutoff, params);
    },
  };
}

/** The brand every `SourceNotReadyError` carries, shared across copies of this package. */
const SOURCE_NOT_READY: unique symbol = Symbol.for("cadf.SourceNotReady") as never;

/**
 * The source's inputs for this day are not there yet (not ingested, not
 * settled). Retryable: the job stops at the day and the next sweep tries
 * again. Extend it for a source's own cases.
 *
 * Recognize it with `SourceNotReadyError.is(error)`, not `instanceof`: the
 * check reads a `Symbol.for("cadf.SourceNotReady")` brand, so it also holds
 * when two copies of the package are loaded (a duplicated install, or a
 * bundler that splits the entry points).
 */
export class SourceNotReadyError extends Error {
  readonly [SOURCE_NOT_READY] = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SourceNotReadyError";
  }

  /** Whether `error` is a `SourceNotReadyError` from any copy of the package. */
  static is(error: unknown): error is SourceNotReadyError {
    return (
      typeof error === "object" &&
      error !== null &&
      (error as { [SOURCE_NOT_READY]?: unknown })[SOURCE_NOT_READY] === true
    );
  }
}

/**
 * The source will never hold the inputs for this day (history that starts
 * after it, or a gap). Not retried: the run fails and alerts, and a person
 * decides. Extend it for a source's own cases.
 */
export class SourceInputMissingError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SourceInputMissingError";
  }
}
