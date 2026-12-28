/** `cadf serve`: the reference publisher service, configured from the environment (docs/publishing.md). */
import { type Env, LEDGER_ENV, PARTY_KEY_ENV } from "../cli-env.js";
import { errorText } from "../internal/util.js";
import { SERVICE_ENV, serviceConfigFromEnv } from "../service/config.js";
import { feedsConfigFromEnv } from "../service/feeds-config.js";
import type { FeedsOptions } from "../service/options.js";
import { type CliOutput, type Command, UsageError } from "./command.js";
import { DOCS_URL } from "./options.js";

/** What each variable sets; one without a line here is listed by its name alone. */
const VARIABLES: Readonly<Record<string, string>> = {
  [SERVICE_ENV.methodology]: "the methodology JSON file (required)",
  [SERVICE_ENV.sources]: "the module that exports the metric sources (required)",
  [SERVICE_ENV.profiles]: "files of profiles the package does not ship, comma-separated",
  [SERVICE_ENV.baseUrl]: "the feed's public root URL (required)",
  [SERVICE_ENV.feedStart]:
    "the first snapshot's as_of: a UTC date (its midnight) or an instant (required)",
  [SERVICE_ENV.every]: "the time between snapshots: PT1H, P1D (default), P1W, P1M…",
  [SERVICE_ENV.updatePolicy]: "when the feed publishes, in words, for discovery",
  [SERVICE_ENV.maxInterval]:
    "the longest silence readers should expect, such as P1D, for discovery",
  [SERVICE_ENV.access]: "public or restricted: who can read the feed, for discovery",
  [SERVICE_ENV.replaces]: 'the feed this one continues, for discovery: {"feed_id": "..."}',
  [SERVICE_ENV.stateDir]: "where the store and the archive live (default ./cadf-state)",
  [SERVICE_ENV.host]: "the address to listen on (default 0.0.0.0)",
  [SERVICE_ENV.port]: "the port to listen on (default 8080)",
  [SERVICE_ENV.network]: "the Canton network: devnet (default), testnet, mainnet…",
  [SERVICE_ENV.mode]: "root (default) or full: what each declaration holds",
  [SERVICE_ENV.publisherParty]: "the publisher party (required with a ledger)",
  [SERVICE_ENV.displayName]: "the publisher's name in discovery",
  [SERVICE_ENV.feedTitle]: "the feed's title in discovery and Atom",
  [SERVICE_ENV.observers]: "observer parties of each declaration, comma-separated",
  [SERVICE_ENV.signingAlg]: "ed25519 (default) or ml-dsa-65",
  [SERVICE_ENV.signingSeed]: "the signing key's seed, 64 hex characters (required with a ledger)",
  [SERVICE_ENV.retiredKeys]: "a JSON file of the public keys that signed earlier items",
  [SERVICE_ENV.sweepMinutes]:
    "minutes between runs of the feed job (default 60, or CADF_EVERY when shorter)",
  [SERVICE_ENV.sourceTimeoutSeconds]: "how long a source may take (default 300; 0 for no limit)",
  [SERVICE_ENV.settleSeconds]: "how long after publishing a snapshot reaches feed pages",
  [SERVICE_ENV.cors]: "1 to let browsers on any origin read the feed",
  [SERVICE_ENV.logErrorDetail]: "1 to log error messages, which can quote source data",
  [SERVICE_ENV.feeds]: "a JSON file of several feeds to publish under the one base URL",
};

const names = Object.values(SERVICE_ENV);
const nameWidth = Math.max(...names.map((name) => name.length)) + 2;
const variableLines = names
  .map((name) => `  ${name.padEnd(nameWidth)}${VARIABLES[name] ?? ""}`.trimEnd())
  .join("\n");

const HELP = `usage: cadf serve

Runs the reference publisher service until SIGINT or SIGTERM: the store, the Canton anchor, the
feed job and the public server. It takes no options; environment variables configure it:

${variableLines}

With ${SERVICE_ENV.feeds}, the file gives each feed its methodology, its sources and what else is its own,
and the other variables hold for every feed. cadf check --feeds <file> checks it.

The Canton ledger, with the credentials cadf validate --ledger takes (cadf validate --help):
  ${LEDGER_ENV.url}     absent: a demo that anchors nothing and keeps nothing
  ${PARTY_KEY_ENV.seed}       the publisher party's own key, 64 hex characters, when the
                               participant does not hold it (cadf party --help)
  ${PARTY_KEY_ENV.synchronizerId}  the synchronizer to sign for (required with that key)

Exit codes:
  0  stopped by a signal
  2  the configuration is not valid, or the service could not start

Example:
  ${SERVICE_ENV.methodology}=methodology.json ${SERVICE_ENV.sources}=sources.mjs \\
  ${SERVICE_ENV.baseUrl}=http://localhost:8080 ${SERVICE_ENV.feedStart}=2027-01-01 cadf serve

Guide: ${DOCS_URL}/publishing.md`;

/** Something that starts, once its configuration was read. */
type Start = (
  options: FeedsOptions,
) => Promise<{ baseUrl: string; port: number; close(): Promise<void>; feeds?: string[] }>;

/** Reads the configuration, for one feed or for several. */
function configured(env: Env): Start {
  // The service is loaded by the start: the other commands need nothing of the publisher.
  if (!env[SERVICE_ENV.feeds]?.trim()) {
    const config = serviceConfigFromEnv(env);
    return async (options) => (await import("../service/service.js")).startService(config, options);
  }
  const config = feedsConfigFromEnv(env);
  return async (options) => {
    const { startFeeds } = await import("../service/feeds.js");
    return { ...(await startFeeds(config, options)), feeds: [...config.feeds.keys()] };
  };
}

async function run(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
  if (argv.length > 0)
    throw new UsageError("cadf serve takes no arguments or options: CADF_* variables configure it");
  let start: Start;
  try {
    start = configured(env);
  } catch (e) {
    throw new UsageError(errorText(e));
  }
  const write = out.log ?? out.stdout;
  const line = (level: string) => (message: string, data?: Record<string, unknown>) =>
    write(`${JSON.stringify({ level, message, ...data })}\n`);
  // Before the start, which can wait long for a storage: a process that is the first of its
  // container gets no signal that it does not listen for.
  const stopped = new Promise<null>((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => done(null));
  });
  let service: Awaited<ReturnType<Start>> | null;
  try {
    const log = { info: line("info"), warn: line("warn"), error: line("error") };
    const starting = start({ env, log });
    service = await Promise.race([starting, stopped]);
    // What was cut off closes what it opened, for a caller that is not about to exit.
    if (service === null)
      starting.then(
        (late) => late.close(),
        () => {},
      );
  } catch (e) {
    out.stderr(`${errorText(e)}\n`);
    return 2;
  }
  // Nothing is served yet, and a start that was cut off is made again as after a crash.
  if (service === null) return 0;
  const { baseUrl, port, feeds } = service;
  line("info")("serving", { baseUrl, port, ...(feeds ? { feeds } : {}) });
  await stopped;
  await service.close();
  return 0;
}

export const serveCommand: Command = {
  name: "serve",
  summary: "run the reference publisher service, configured from CADF_* variables",
  help: HELP,
  run,
};
