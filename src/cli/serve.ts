/** `cadf serve`: the reference publisher service, configured from the environment (docs/publishing.md). */
import { type Env, LEDGER_ENV } from "../cli-env.js";
import { errorText } from "../internal/util.js";
import { SERVICE_ENV, type ServiceConfig, serviceConfigFromEnv } from "../service/config.js";
import { type CliOutput, type Command, UsageError } from "./command.js";
import { DOCS_URL } from "./options.js";

/** What each variable sets; one without a line here is listed by its name alone. */
const VARIABLES: Readonly<Record<string, string>> = {
  [SERVICE_ENV.methodology]: "the methodology JSON file (required)",
  [SERVICE_ENV.sources]: "the module that exports the metric sources (required)",
  [SERVICE_ENV.profiles]: "files of profiles the package does not ship, comma-separated",
  [SERVICE_ENV.baseUrl]: "the feed's public root URL (required)",
  [SERVICE_ENV.feedStart]: "the first snapshot date, YYYY-MM-DD (required)",
  [SERVICE_ENV.stateDir]: "where the store and the archive live (default ./cadf-state)",
  [SERVICE_ENV.host]: "the address to listen on (default 0.0.0.0)",
  [SERVICE_ENV.port]: "the port to listen on (default 8080)",
  [SERVICE_ENV.network]: "devnet (default), testnet, mainnet or localnet",
  [SERVICE_ENV.mode]: "root (default) or full: what each declaration holds",
  [SERVICE_ENV.publisherParty]: "the publisher party (required with a ledger)",
  [SERVICE_ENV.displayName]: "the publisher's name in discovery",
  [SERVICE_ENV.feedTitle]: "the feed's title in discovery and Atom",
  [SERVICE_ENV.observers]: "observer parties of each declaration, comma-separated",
  [SERVICE_ENV.signingAlg]: "ed25519 (default) or ml-dsa-65",
  [SERVICE_ENV.signingSeed]: "the signing key's seed, 64 hex characters (required with a ledger)",
  [SERVICE_ENV.retiredKeys]: "a JSON file of the public keys that signed earlier items",
  [SERVICE_ENV.sweepMinutes]: "minutes between runs of the feed job (default 60)",
  [SERVICE_ENV.sourceTimeoutSeconds]: "how long a source may take (default 300; 0 for no limit)",
  [SERVICE_ENV.settleSeconds]: "how long after publishing a snapshot reaches feed pages",
  [SERVICE_ENV.cors]: "1 to let browsers on any origin read the feed",
  [SERVICE_ENV.logErrorDetail]: "1 to log error messages, which can quote source data",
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

The Canton ledger, with the credentials cadf validate --ledger takes (cadf validate --help):
  ${LEDGER_ENV.url}  absent: a demo that anchors nothing and keeps nothing

Exit codes:
  0  stopped by a signal
  2  the configuration is not valid, or the service could not start

Example:
  ${SERVICE_ENV.methodology}=methodology.json ${SERVICE_ENV.sources}=sources.mjs \\
  ${SERVICE_ENV.baseUrl}=http://localhost:8080 ${SERVICE_ENV.feedStart}=2027-01-01 cadf serve

Guide: ${DOCS_URL}/publishing.md`;

async function run(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
  if (argv.length > 0)
    throw new UsageError("cadf serve takes no arguments or options: CADF_* variables configure it");
  let config: ServiceConfig;
  try {
    config = serviceConfigFromEnv(env);
  } catch (e) {
    throw new UsageError(errorText(e));
  }
  // Loaded here: the other commands need nothing of the publisher.
  const { startService } = await import("../service/service.js");
  const write = out.log ?? out.stdout;
  const line = (level: string) => (message: string, data?: Record<string, unknown>) =>
    write(`${JSON.stringify({ level, message, ...data })}\n`);
  let service: Awaited<ReturnType<typeof startService>>;
  try {
    service = await startService(config, {
      env,
      log: { info: line("info"), warn: line("warn"), error: line("error") },
    });
  } catch (e) {
    out.stderr(`${errorText(e)}\n`);
    return 2;
  }
  line("info")("serving", { baseUrl: service.baseUrl, port: service.port });
  await new Promise<void>((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => done());
  });
  await service.close();
  return 0;
}

export const serveCommand: Command = {
  name: "serve",
  summary: "run the reference publisher service, configured from CADF_* variables",
  help: HELP,
  run,
};
