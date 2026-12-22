/**
 * The reference publisher service: one process that publishes a feed on a
 * schedule and serves it. It only wires what the packages already provide:
 * the methodology file, the operator's metric sources, the publisher and the
 * feed job (`runJob`), the Canton anchor (`CantonDeclarationLedger`) and the
 * feed server (`createFeedHandler`). `cadf serve` runs it from the environment
 * (see docs/publishing.md).
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CantonDeclarationLedger } from "../canton/index.js";
import { type Env, LEDGER_ENV, tokenFromEnv } from "../cli-env.js";
import { ed25519SeedSigner, mlDsa65SeedSigner, signingKeyIdFor } from "../core/index.js";
import { isRecord } from "../internal/util.js";
import {
  type ArchiveWriter,
  checkSources,
  type LedgerClient,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type MetricSourceRegistry,
  type PublisherContext,
  parseMethodology,
  type Store,
} from "../publisher/index.js";
import {
  type AlertLog,
  effectiveMethodologyAt,
  type JobResult,
  logAlertSink,
  MemoryFreezeStore,
  methodologyWithHash,
  runJob,
} from "../runtime/index.js";
import {
  activeKeyFor,
  bundledMethodologyFrom,
  createFeedHandler,
  DEFAULT_PAGE_SIZE,
  feedUrls,
  MemoryFeedReader,
} from "../server/index.js";
import type { ServiceConfig } from "./config.js";
import { FileArchive, FileStore } from "./file-adapters.js";
import { jsonApiLedger } from "./json-api-ledger.js";

export interface RunningService {
  /** The URL the feed is served at (`CADF_BASE_URL`). */
  baseUrl: string;
  /** The port the server listens on. */
  port: number;
  /** Runs the feed job once, now, unless a run is already in progress (then it waits for that run). */
  sweep(now?: Date): Promise<JobResult | null>;
  close(): Promise<void>;
}

export interface StartOptions {
  env: Env;
  log: AlertLog;
  /** Run the job at start and then every `sweepMinutes`. Default true. */
  autoSweep?: boolean;
  /** Replaces the ledger the service anchors on; for tests. */
  ledger?: LedgerClient;
}

/** What a sources module may export: the registry, or a function that builds it from the environment. */
type SourcesExport =
  | MetricSourceRegistry
  | ((env: Env) => MetricSourceRegistry | Promise<MetricSourceRegistry>);

async function loadSources(file: string, env: Env): Promise<MetricSourceRegistry> {
  const mod: unknown = await import(pathToFileURL(resolve(file)).href);
  const exported = isRecord(mod)
    ? ((mod.sources ?? mod.default) as SourcesExport | undefined)
    : undefined;
  const registry = typeof exported === "function" ? await exported(env) : exported;
  if (
    !isRecord(registry) ||
    Object.values(registry).some((s) => !isRecord(s) || typeof s.compute !== "function")
  )
    throw new Error(
      `${file} must export \`sources\` (or a default export): an object of MetricSources, or a function returning one`,
    );
  const kindless = Object.entries(registry)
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
  return registry as MetricSourceRegistry;
}

function nodeListener(handle: (request: Request) => Promise<Response>, baseOrigin: string) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers))
        if (typeof value === "string") headers.set(name, value);
      const response = await handle(
        new Request(`${baseOrigin}${req.url}`, { method: req.method ?? "GET", headers }),
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(new Uint8Array(await response.arrayBuffer()));
    } catch {
      // The handler rejects only when the host fails (a reader that cannot reach its storage).
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end("internal error");
    }
  };
}

export async function startService(
  config: ServiceConfig,
  opts: StartOptions,
): Promise<RunningService> {
  const methodology = parseMethodology(readFileSync(config.methodologyFile, "utf8"));
  const sources = await loadSources(config.sourcesModule, opts.env);
  const missing = [...new Set(methodology.metrics.map((m) => m.source_key))].filter(
    (k) => !(k in sources),
  );
  if (missing.length > 0)
    throw new Error(`${config.sourcesModule} has no source for source_key ${missing.join(", ")}`);
  const problems = checkSources(methodology, sources);
  if (problems.length > 0) throw new Error(`${config.sourcesModule}: ${problems.join("; ")}`);

  const seed = config.signingSeed ?? crypto.getRandomValues(new Uint8Array(32));
  const alg = config.signingAlg;
  const seedSigner = alg === "ml-dsa-65" ? mlDsa65SeedSigner : ed25519SeedSigner;
  const publicKey = await seedSigner("", seed).publicKey();
  const signer = seedSigner(signingKeyIdFor(methodology.feed_id, publicKey, alg), seed);
  const clock = { now: () => new Date() };
  const publisherParty = config.publisherParty ?? `demo-publisher::1220${"0".repeat(64)}`;

  let store: Store & MemoryStore;
  let archive: ArchiveWriter & { get(key: string): Promise<string | null> };
  let ledger: LedgerClient;
  if (config.demo) {
    opts.log.warn(
      "no ledger configured: demo mode, nothing is anchored on Canton or kept after a restart",
      {
        variable: LEDGER_ENV.url,
      },
    );
    const memory = new MemoryArchive();
    store = new MemoryStore();
    archive = { put: (k, b, t) => memory.put(k, b, t), get: async (k) => memory.text(k) ?? null };
    ledger = opts.ledger ?? new MemoryLedger(clock);
  } else {
    store = new FileStore(config.stateDir);
    archive = new FileArchive(`${config.stateDir}/archive`);
    const token = tokenFromEnv(opts.env);
    ledger =
      opts.ledger ??
      new CantonDeclarationLedger({
        api: jsonApiLedger({ url: opts.env[LEDGER_ENV.url] ?? "", ...(token ? { token } : {}) }),
        publisherParty,
      });
  }

  const urls = feedUrls(config.baseUrl, methodology.feed_id);
  const publisherContext: Omit<PublisherContext, "methodology"> = {
    config: {
      network: config.network,
      mode: config.mode,
      padToTreeSize: 0,
      methodologyUrl: urls.methodology,
      observers: config.observers,
      publisherParty,
      feedStart: config.feedStart,
    },
    adapters: { sources, store, ledger, signer, archive, clock },
  };
  // Operator freezes live in memory; a restart clears them. The methodology file's own
  // `rule.freeze` and `freeze_tags` are the durable way to hold a metric (docs/publishing.md).
  const freezes = new MemoryFreezeStore();
  const deps = {
    methodology,
    effectiveMethodology: effectiveMethodologyAt(freezes, methodology),
    methodologyFor: methodologyWithHash(freezes, methodology),
    context: (m: typeof methodology): PublisherContext => ({ ...publisherContext, methodology: m }),
    alerts: logAlertSink(opts.log),
  };

  const handle = createFeedHandler(
    {
      config: {
        network: config.network,
        publisher: { partyId: publisherParty, displayName: config.displayName, cnsName: null },
        feedTitle: config.feedTitle ?? methodology.name,
        mode: config.mode,
        observers: config.observers,
        configuredKeys: [],
        pageSize: DEFAULT_PAGE_SIZE,
        settleSeconds: config.settleSeconds,
      },
      bundled: bundledMethodologyFrom(methodology),
      reader: MemoryFeedReader.fromStore(store, methodology.feed_id),
      archive,
      activeKey: async () => activeKeyFor(methodology.feed_id, publicKey, alg),
      baseUrl: config.baseUrl,
      feedStart: config.feedStart,
      now: () => new Date(),
    },
    { basePath: new URL(config.baseUrl).pathname, cors: config.cors },
  );
  const server = createServer(nodeListener(handle, new URL(config.baseUrl).origin));
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(config.port, config.host, done);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  // Runs of one feed must not overlap. A sweep asked for while one runs gets that run's
  // result instead of queueing another: a run slower than the interval would otherwise
  // pile up timer sweeps without bound.
  let running: Promise<JobResult | null> | null = null;
  const sweep = (now: Date = new Date()): Promise<JobResult | null> => {
    if (running) return running;
    const run = (async () => {
      try {
        return await runJob(deps, now);
      } catch (error) {
        opts.log.error("cadf job failed", { error: error instanceof Error ? error.name : "error" });
        return null;
      } finally {
        running = null;
      }
    })();
    running = run;
    return run;
  };
  const timer =
    opts.autoSweep === false ? null : setInterval(() => void sweep(), config.sweepMinutes * 60_000);
  if (timer) void sweep();

  return {
    baseUrl: config.baseUrl,
    port,
    sweep,
    async close() {
      if (timer) clearInterval(timer);
      await running;
      server.closeAllConnections();
      await new Promise<void>((done, fail) => server.close((e) => (e ? fail(e) : done())));
    },
  };
}
