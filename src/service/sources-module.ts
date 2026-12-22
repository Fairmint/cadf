/** The operator's metric sources, loaded from a module file. */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Env } from "../cli-env.js";
import { isRecord } from "../internal/util.js";
import { checkSources } from "../publisher/run.js";
import type { Methodology, MetricSourceRegistry } from "../publisher/types.js";

/** What a sources module may export: the registry, or a function that builds it from the environment. */
type SourcesExport =
  | MetricSourceRegistry
  | ((env: Env) => MetricSourceRegistry | Promise<MetricSourceRegistry>);

export interface SourcesModule {
  /** The registry the module exports, checked. A factory is called with the environment and may be async. */
  build(): Promise<MetricSourceRegistry>;
  /** Lets go of what the module holds open (a connection pool): its `close` export, if any. */
  close(): Promise<void>;
}

function registryOf(file: string, value: unknown): MetricSourceRegistry {
  if (
    !isRecord(value) ||
    Object.values(value).some((s) => !isRecord(s) || typeof s.compute !== "function")
  )
    throw new Error(
      `${file} must export \`sources\` (or a default export): an object of MetricSources, or a function (async or not) that returns one`,
    );
  const kindless = Object.entries(value)
    .filter(([, s]) => {
      const kinds = (s as { kinds?: unknown }).kinds;
      return (
        !Array.isArray(kinds) ||
        kinds.length === 0 ||
        kinds.some((k) => k !== "point" && k !== "flow")
      );
    })
    .map(([key]) => key);
  if (kindless.length > 0)
    throw new Error(
      `${file}: every MetricSource states its \`kinds\` ("point", "flow" or both); ${kindless.join(", ")} does not`,
    );
  return value as MetricSourceRegistry;
}

/** Imports `file`, which runs its code. `make` gives what it exports, made by its factory when it has one. */
async function importModule(
  file: string,
  env: Env,
): Promise<{ make(): Promise<unknown>; close(): Promise<void> }> {
  const mod: unknown = await import(pathToFileURL(resolve(file)).href);
  const exports = isRecord(mod) ? mod : {};
  const { close } = exports;
  if (close !== undefined && typeof close !== "function")
    throw new Error(`${file} exports \`close\`, which must be a function`);
  const exported = (exports.sources ?? exports.default) as SourcesExport | undefined;
  return {
    make: async () => (typeof exported === "function" ? await exported(env) : exported),
    close: async () => {
      await (close as (() => unknown) | undefined)?.();
    },
  };
}

/**
 * Imports `file`, which runs its code. Call `close` also when `build` fails: a
 * factory may have opened a connection before it threw.
 */
export async function importSources(file: string, env: Env): Promise<SourcesModule> {
  const { make, close } = await importModule(file, env);
  return { build: async () => registryOf(file, await make()), close };
}

/** The factory of a sources module failed or is not done: a database is down, for example. Restricted, by its cause. */
export class SourcesUnavailableError extends Error {
  constructor(file: string, options?: { cause: unknown }) {
    super(`the sources of ${file} are not available`, options);
    this.name = "SourcesUnavailableError";
  }
}

/** A sources module whose factory may fail and be called again. */
export interface ReopenedSources {
  /** What the module exports, checked; one that is there already is not built again. */
  open(): Promise<MetricSourceRegistry>;
  /**
   * Closes the module, once a call of its factory that still runs has ended:
   * what that opens is closed too. After it, `open` calls the factory no more.
   */
  close(): Promise<void>;
}

/**
 * Imports `file` for a service of several feeds, where a feed whose sources
 * cannot be opened must not hold back the others: `open` throws
 * `SourcesUnavailableError` when the factory fails, and may be called again.
 * The module is closed after each call that failed, before the next one: it may
 * remember only the last pool it opened. So the factory must open anew what
 * `close` ends (`pool = new Pool()`, not `pool ??= new Pool()`). `closeFailed` runs that `close`,
 * decides how long to wait for it, and never rejects.
 */
export async function reopenedSources(
  file: string,
  env: Env,
  closeFailed: (close: () => Promise<void>) => Promise<void>,
): Promise<ReopenedSources> {
  const { make, close } = await importModule(file, env);
  /** The one call that all who share the module wait for, its cleanup included; null after one that failed. */
  let opening: Promise<unknown> | null = null;
  let closed = false;
  const call = async (): Promise<unknown> => {
    try {
      return await make();
    } catch (cause) {
      await closeFailed(close);
      opening = null;
      throw new SourcesUnavailableError(file, { cause });
    }
  };
  return {
    async open() {
      if (closed) throw new SourcesUnavailableError(file);
      opening ??= call();
      return registryOf(file, await opening);
    },
    async close() {
      closed = true;
      const opened = await opening?.then(
        () => true,
        () => false,
      );
      if (opened) await close();
    },
  };
}

/** What stops `sources` from computing `methodology`, naming where they came from; empty when nothing does. */
export function sourceProblems(
  methodology: Methodology,
  sources: MetricSourceRegistry,
  from: string,
): string[] {
  const missing = [...new Set(methodology.metrics.map((m) => m.source_key))].filter(
    (k) => !(k in sources),
  );
  if (missing.length > 0) return [`${from} has no source for source_key ${missing.join(", ")}`];
  return checkSources(methodology, sources).map((p) => `${from}: ${p}`);
}

/** Throws unless `sources` computes `methodology`. */
export function assertSources(
  methodology: Methodology,
  sources: MetricSourceRegistry,
  from: string,
): MetricSourceRegistry {
  const problems = sourceProblems(methodology, sources, from);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return sources;
}

/** Where sources came from that no module exports. */
export const GIVEN = "the given sources";
