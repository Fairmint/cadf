/** The operator's metric sources, loaded from a module file. */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Env } from "../cli-env.js";
import { isRecord } from "../internal/util.js";
import { checkSources } from "../publisher/run.js";
import type { Methodology, MetricSourceRegistry } from "../publisher/types.js";

/** What a sources module may export: the registry, or a function that builds it from the environment. */
type SourcesExport =
  MetricSourceRegistry | ((env: Env) => MetricSourceRegistry | Promise<MetricSourceRegistry>);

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

/**
 * Imports `file`, which runs its code. The object is the same for every path
 * under which Node finds the same module, so it tells one module from another.
 */
export async function loadModule(file: string): Promise<object> {
  return (await import(pathToFileURL(resolve(file)).href)) as object;
}

/** What `mod`, loaded from `file`, exports. `make` gives it as made by its factory when it has one. */
function exportsOf(file: string, mod: object, env: Env) {
  const { close, sources, default: standard } = mod as Record<string, unknown>;
  if (close !== undefined && typeof close !== "function")
    throw new Error(`${file} exports \`close\`, which must be a function`);
  const exported = (sources ?? standard) as SourcesExport | undefined;
  return {
    make: async (): Promise<unknown> =>
      typeof exported === "function" ? await exported(env) : exported,
    close: async (): Promise<void> => {
      await (close as (() => unknown) | undefined)?.();
    },
  };
}

/**
 * The sources of `mod`, loaded from `file`. Call `close` also when `build`
 * fails: a factory may have opened a connection before it threw.
 */
export function sourcesOf(file: string, mod: object, env: Env): SourcesModule {
  const { make, close } = exportsOf(file, mod, env);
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
   * what that opens is closed too. Waits for a `close` after a failed call that
   * still runs. After it, `open` calls the factory no more.
   */
  close(): Promise<void>;
}

/**
 * As `sourcesOf`, for a service of several feeds, where a feed whose sources
 * cannot be opened must not hold back the others: `open` throws
 * `SourcesUnavailableError` when the factory fails, and may be called again.
 * The module is closed after each call that failed, and the factory is called
 * again only once that `close` ended, however long it takes: the module may
 * remember only the last pool it opened, and a late `close` would end the next
 * one. Until then `open` fails as the call did. So the factory must open anew
 * what `close` ends (`pool = new Pool()`, not `pool ??= new Pool()`).
 * `closeFailed` runs that `close`, decides how long the failed call waits for
 * it, and never rejects.
 */
export function reopenedSources(
  file: string,
  mod: object,
  env: Env,
  closeFailed: (close: () => Promise<void>) => Promise<void>,
): ReopenedSources {
  const { make, close } = exportsOf(file, mod, env);
  /** The one call that all who share the module wait for; null after one that failed, once its cleanup ended. */
  let opening: Promise<unknown> | null = null;
  let cleanup: Promise<void> | null = null;
  let closed = false;
  const call = async (): Promise<unknown> => {
    try {
      return await make();
    } catch (cause) {
      await closeFailed(() => {
        cleanup = close().finally(() => {
          opening = null;
        });
        return cleanup;
      });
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
      // `closeFailed` was told when it fails.
      else await cleanup?.catch(() => {});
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
    (k) => k !== undefined && !(k in sources),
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
