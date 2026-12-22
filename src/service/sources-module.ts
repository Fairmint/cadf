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

/**
 * Imports `file`, which runs its code. Call `close` also when `build` fails: a
 * factory may have opened a connection before it threw.
 */
export async function importSources(file: string, env: Env): Promise<SourcesModule> {
  const mod: unknown = await import(pathToFileURL(resolve(file)).href);
  const exports = isRecord(mod) ? mod : {};
  const { close } = exports;
  if (close !== undefined && typeof close !== "function")
    throw new Error(`${file} exports \`close\`, which must be a function`);
  const exported = (exports.sources ?? exports.default) as SourcesExport | undefined;
  return {
    build: async () =>
      registryOf(file, typeof exported === "function" ? await exported(env) : exported),
    close: async () => {
      await (close as (() => unknown) | undefined)?.();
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
