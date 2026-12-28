/**
 * The reference publisher service's configuration, read from environment
 * variables (see docs/deploying.md). Every problem is reported at once, so
 * a deployment is fixed in one pass.
 */
import { type Env, HEX_SEED, LEDGER_ENV, PARTY_KEY_ENV, partyKeyFromEnv } from "../cli-env.js";
import {
  isSignatureAlgorithm,
  SIGNATURE_ALGORITHMS,
  type SignatureAlgorithm,
} from "../core/algorithms.js";
import type { FeedReference, Network, PublicationMode } from "../core/types.js";
import { isCalendarDate } from "../internal/time.js";
import { errorText } from "../internal/util.js";
import { isInstant, nextScheduled, type Schedule, secondsBetween } from "../rules/schedule.js";
import { DEFAULT_SETTLE_SECONDS } from "../server/config.js";
import { SCHEMA_BASE, SCHEMA_FILES, schemaRegistry } from "../validate/schemas.js";

export const SERVICE_ENV = {
  methodology: "CADF_METHODOLOGY",
  sources: "CADF_SOURCES",
  stateDir: "CADF_STATE_DIR",
  baseUrl: "CADF_BASE_URL",
  host: "CADF_HOST",
  port: "CADF_PORT",
  network: "CADF_NETWORK",
  mode: "CADF_MODE",
  publisherParty: "CADF_PUBLISHER_PARTY",
  displayName: "CADF_DISPLAY_NAME",
  feedTitle: "CADF_FEED_TITLE",
  feedStart: "CADF_FEED_START",
  every: "CADF_EVERY",
  updatePolicy: "CADF_UPDATE_POLICY",
  maxInterval: "CADF_MAX_INTERVAL",
  access: "CADF_ACCESS",
  replaces: "CADF_REPLACES",
  observers: "CADF_OBSERVERS",
  signingAlg: "CADF_SIGNING_ALG",
  signingSeed: "CADF_SIGNING_SEED",
  sweepMinutes: "CADF_SWEEP_MINUTES",
  settleSeconds: "CADF_SETTLE_SECONDS",
  cors: "CADF_CORS",
  profiles: "CADF_PROFILES",
  retiredKeys: "CADF_RETIRED_KEYS",
  sourceTimeoutSeconds: "CADF_SOURCE_TIMEOUT_SECONDS",
  logErrorDetail: "CADF_LOG_ERROR_DETAIL",
  feeds: "CADF_FEEDS",
} as const;

/** What a source gets to answer in, unless configured: long for a query, short for a hung one. */
export const DEFAULT_SOURCE_TIMEOUT_SECONDS = 300;

const NETWORK_RE = /^[a-z0-9][a-z0-9-]*$/;
/** One snapshot a day, unless configured. */
const DEFAULT_EVERY = "P1D";
/** Runs are at most an hour apart, unless configured. */
const DEFAULT_SWEEP_MINUTES = 60;

export interface ServiceConfig {
  /** Path of the methodology JSON file. */
  methodologyFile: string;
  /** Path of the module that exports the metric sources (`sources`, or a default export). */
  sourcesModule: string;
  stateDir: string;
  /** The public root, no trailing slash. */
  baseUrl: string;
  host: string;
  port: number;
  network: Network;
  mode: PublicationMode;
  /** Null only for a demo run with no ledger. */
  publisherParty: string | null;
  displayName: string;
  feedTitle: string | null;
  /** The snapshots the service publishes: the first `as_of`, then one every `every`. */
  schedule: Schedule;
  /** What discovery says of the feed (`ServingConfig`). */
  access?: "public" | "restricted";
  updatePolicy?: string;
  maxInterval?: string;
  replaces?: FeedReference;
  observers: string[];
  /** The algorithm of the signing key. */
  signingAlg: SignatureAlgorithm;
  /** 32-byte seed of the signing key, or null for a demo run (a fresh key each start). */
  signingSeed: Uint8Array | null;
  sweepMinutes: number;
  /** Feed pages list a snapshot only this long after its publish step (`ServingConfig.settleSeconds`). */
  settleSeconds: number;
  cors: boolean;
  /** True when no Canton ledger is configured: nothing is anchored, nothing survives a restart. */
  demo: boolean;
  /** Files of profiles the package does not ship, to check the methodology against. */
  profileFiles?: string[];
  /** File with a JSON array of `signingKey` objects: the keys that signed earlier items. */
  retiredKeysFile?: string | null;
  /** How long a source may take, in seconds; 0 for no limit. Default `DEFAULT_SOURCE_TIMEOUT_SECONDS`. */
  sourceTimeoutSeconds?: number;
  /** Log error messages and waiting reasons too. RESTRICTED: they can quote source data. */
  logErrorDetail?: boolean;
}

/** The feed `text` names, as discovery will, or null when it is not a `feedRef`. */
function feedReferenceOf(text: string): FeedReference | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const schema = `${SCHEMA_BASE}${SCHEMA_FILES.common}#/$defs/feedRef`;
  return schemaRegistry().validate(schema, value).length === 0 ? (value as FeedReference) : null;
}

/** What a host gives `startService` itself, so its variables are not needed (`StartOptions`). */
export interface ProvidedParts {
  signer?: unknown;
  ledger?: unknown;
  sources?: unknown;
}

/** setInterval treats a delay above 2^31 - 1 ms (about 24.8 days) as 1 ms. */
const MAX_SWEEP_MINUTES = Math.floor(2_147_483_647 / 60_000);

/** About how many minutes an interval is (a month counts as its first one), or null when it is none. */
function intervalMinutes(every: string): number | null {
  const from = "2000-01-01T00:00:00Z";
  try {
    return secondsBetween(from, nextScheduled({ every, from }, from)) / 60;
  } catch {
    return null;
  }
}

function listOf(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
}

/**
 * Reads the configuration, or throws one `Error` that lists every problem.
 * Pass what you give `startService` yourself as `provided`: with your own
 * `signer`, `CADF_SIGNING_SEED` is not needed; with your own `ledger`,
 * `CADF_LEDGER_JSON_API_URL` is not, and the service is no demo; with your own
 * `sources`, `CADF_SOURCES` is not.
 */
export function serviceConfigFromEnv(env: Env, provided: ProvidedParts = {}): ServiceConfig {
  const { config, problems } = readServiceConfig(env, provided);
  throwProblems(problems);
  return config;
}

/** Throws one error that lists `problems`, if there are any. */
export function throwProblems(problems: readonly string[]): void {
  if (problems.length > 0) throw new Error(`invalid configuration:\n- ${problems.join("\n- ")}`);
}

/** The configuration with every problem of it; one with a problem must not be used. */
export function readServiceConfig(
  env: Env,
  provided: ProvidedParts,
): { config: ServiceConfig; problems: string[] } {
  const problems: string[] = [];
  const text = (name: string): string | undefined => env[name]?.trim() || undefined;
  const required = (name: string): string => {
    const v = text(name);
    if (v === undefined) problems.push(`${name} is required`);
    return v ?? "";
  };

  const methodologyFile = required(SERVICE_ENV.methodology);
  const sourcesModule = provided.sources
    ? (text(SERVICE_ENV.sources) ?? "")
    : required(SERVICE_ENV.sources);
  const baseUrl = required(SERVICE_ENV.baseUrl).replace(/\/+$/, "");
  if (baseUrl !== "" && !/^https?:\/\/[^/\s]/.test(baseUrl))
    problems.push(`${SERVICE_ENV.baseUrl} must be an http(s) URL`);
  const start = required(SERVICE_ENV.feedStart);
  // A date stands for the instant it begins.
  const from = isCalendarDate(start) ? `${start}T00:00:00Z` : start;
  const every = text(SERVICE_ENV.every) ?? DEFAULT_EVERY;
  if (start !== "" && !isInstant(from))
    problems.push(`${SERVICE_ENV.feedStart} must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ`);
  const everyMinutes = intervalMinutes(every);
  if (everyMinutes === null)
    problems.push(`${SERVICE_ENV.every} must be an interval such as PT1H, P1D, P1W or P1M`);
  const maxInterval = text(SERVICE_ENV.maxInterval);
  if (maxInterval !== undefined && intervalMinutes(maxInterval) === null)
    problems.push(`${SERVICE_ENV.maxInterval} must be an interval such as PT1H, P1D or P1M`);
  const access = text(SERVICE_ENV.access);
  if (access !== undefined && access !== "public" && access !== "restricted")
    problems.push(`${SERVICE_ENV.access} must be public or restricted`);
  const updatePolicy = text(SERVICE_ENV.updatePolicy);
  const replacesText = text(SERVICE_ENV.replaces);
  const replaces = replacesText === undefined ? undefined : feedReferenceOf(replacesText);
  if (replaces === null)
    problems.push(
      `${SERVICE_ENV.replaces} must be {"feed_id": ...}, with discovery_url, log_size and log_root when known`,
    );

  const network = (text(SERVICE_ENV.network) ?? "devnet") as Network;
  if (!NETWORK_RE.test(network))
    problems.push(`${SERVICE_ENV.network} must be a name such as mainnet or devnet`);
  const mode = (text(SERVICE_ENV.mode) ?? "root") as PublicationMode;
  if (mode !== "root" && mode !== "full") problems.push(`${SERVICE_ENV.mode} must be root or full`);

  const port = Number(text(SERVICE_ENV.port) ?? "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    problems.push(`${SERVICE_ENV.port} must be a port number`);
  const sweepMinutes = Number(
    text(SERVICE_ENV.sweepMinutes) ??
      Math.max(
        1,
        Math.min(DEFAULT_SWEEP_MINUTES, Math.floor(everyMinutes ?? DEFAULT_SWEEP_MINUTES)),
      ),
  );
  if (!Number.isFinite(sweepMinutes) || sweepMinutes < 1 || sweepMinutes > MAX_SWEEP_MINUTES)
    problems.push(
      `${SERVICE_ENV.sweepMinutes} must be a number of minutes from 1 to ${MAX_SWEEP_MINUTES}`,
    );

  const settleSeconds = Number(text(SERVICE_ENV.settleSeconds) ?? String(DEFAULT_SETTLE_SECONDS));
  if (!Number.isFinite(settleSeconds) || settleSeconds < 0)
    problems.push(`${SERVICE_ENV.settleSeconds} must be a number of seconds, 0 or more`);

  const sourceTimeoutSeconds = Number(
    text(SERVICE_ENV.sourceTimeoutSeconds) ?? String(DEFAULT_SOURCE_TIMEOUT_SECONDS),
  );
  // As for the sweep, a longer timer would fire at once.
  if (!(sourceTimeoutSeconds >= 0 && sourceTimeoutSeconds <= MAX_SWEEP_MINUTES * 60))
    problems.push(
      `${SERVICE_ENV.sourceTimeoutSeconds} must be a number of seconds from 0 (no limit) to ${MAX_SWEEP_MINUTES * 60}`,
    );

  const demo = text(LEDGER_ENV.url) === undefined && !provided.ledger;
  if (demo && network === "mainnet")
    problems.push(`${LEDGER_ENV.url} is required on mainnet: a demo run anchors nothing`);
  const publisherParty = text(SERVICE_ENV.publisherParty) ?? null;
  if (!demo && publisherParty === null) problems.push(`${SERVICE_ENV.publisherParty} is required`);

  const signingAlg = text(SERVICE_ENV.signingAlg) ?? "ed25519";
  if (!isSignatureAlgorithm(signingAlg))
    problems.push(`${SERVICE_ENV.signingAlg} must be ${SIGNATURE_ALGORITHMS.join(" or ")}`);
  const seedText = text(SERVICE_ENV.signingSeed);
  if (seedText !== undefined && !HEX_SEED.test(seedText))
    problems.push(`${SERVICE_ENV.signingSeed} must be 64 hex characters (a 32-byte seed)`);
  if (seedText === undefined && !demo && !provided.signer)
    problems.push(
      `${SERVICE_ENV.signingSeed} is required: a new key at each start would break the feed`,
    );

  if (!demo && !provided.ledger) {
    try {
      partyKeyFromEnv(env);
    } catch (e) {
      problems.push(errorText(e));
    }
    // `prepareFeed` compares the key of a signer the host gives.
    if (
      !provided.signer &&
      seedText !== undefined &&
      seedText.toLowerCase() === text(PARTY_KEY_ENV.seed)?.toLowerCase()
    )
      problems.push(`${PARTY_KEY_ENV.seed} must be another key than ${SERVICE_ENV.signingSeed}`);
  }

  const observers = listOf(text(SERVICE_ENV.observers));
  if (publisherParty !== null && observers.includes(publisherParty)) {
    problems.push(
      `${SERVICE_ENV.observers} must not name the publisher party ${SERVICE_ENV.publisherParty}`,
    );
  }

  const config: ServiceConfig = {
    methodologyFile,
    sourcesModule,
    stateDir: text(SERVICE_ENV.stateDir) ?? "./cadf-state",
    baseUrl,
    host: text(SERVICE_ENV.host) ?? "0.0.0.0",
    port,
    network,
    mode,
    publisherParty,
    displayName: text(SERVICE_ENV.displayName) ?? publisherParty ?? "CADF demo publisher",
    feedTitle: text(SERVICE_ENV.feedTitle) ?? null,
    schedule: { every, from },
    ...(access === "public" || access === "restricted" ? { access } : {}),
    ...(updatePolicy === undefined ? {} : { updatePolicy }),
    ...(maxInterval === undefined ? {} : { maxInterval }),
    ...(replaces ? { replaces } : {}),
    observers,
    signingAlg: isSignatureAlgorithm(signingAlg) ? signingAlg : "ed25519",
    signingSeed: seedText === undefined ? null : Uint8Array.from(Buffer.from(seedText, "hex")),
    sweepMinutes,
    settleSeconds,
    cors: text(SERVICE_ENV.cors) === "1",
    demo,
    profileFiles: listOf(text(SERVICE_ENV.profiles)),
    retiredKeysFile: text(SERVICE_ENV.retiredKeys) ?? null,
    sourceTimeoutSeconds,
    logErrorDetail: text(SERVICE_ENV.logErrorDetail) === "1",
  };
  return { config, problems };
}
