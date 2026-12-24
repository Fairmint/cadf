/**
 * The configuration of a service of several feeds: one JSON file, named by
 * `CADF_FEEDS`, says what is each feed's own, and the environment what they
 * share. A member of the file is a variable's name in lower case without
 * `CADF_`, and means the same. Secrets stay in the environment: the file names
 * the variable that holds a seed.
 */
import { dirname, resolve } from "node:path";
import type { Env } from "../cli-env.js";
import { parseStrictJson } from "../core/canonical-json.js";
import { FEED_ID_RE } from "../core/types.js";
import { errorText, isRecord } from "../internal/util.js";
import type { Methodology } from "../publisher/types.js";
import { isFrozenName } from "../runtime/freeze.js";
import { RESERVED_FEED_IDS } from "../server/config.js";
import {
  HEX_SEED,
  type ProvidedParts,
  readServiceConfig,
  SERVICE_ENV,
  type ServiceConfig,
  throwProblems,
} from "./config.js";
import { nodeFiles } from "./files.js";
import { feedStateDirs } from "./state-dir.js";

/** The configuration of `startFeeds`. */
export interface FeedsConfig {
  /** `CADF_STATE_DIR`: where the operator commands find out each feed's own directory. */
  stateDir: string;
  /** Each feed's configuration, by feed id, with a state directory of its own. */
  feeds: ReadonlyMap<string, ServiceConfig>;
}

/** What a feed can have of its own, and the variable that says it for a service of one feed. */
const MEMBERS: Readonly<Record<string, string>> = {
  methodology: SERVICE_ENV.methodology,
  sources: SERVICE_ENV.sources,
  profiles: SERVICE_ENV.profiles,
  feed_start: SERVICE_ENV.feedStart,
  every: SERVICE_ENV.every,
  update_policy: SERVICE_ENV.updatePolicy,
  max_interval: SERVICE_ENV.maxInterval,
  access: SERVICE_ENV.access,
  replaces: SERVICE_ENV.replaces,
  feed_title: SERVICE_ENV.feedTitle,
  state_dir: SERVICE_ENV.stateDir,
  mode: SERVICE_ENV.mode,
  signing_alg: SERVICE_ENV.signingAlg,
  signing_seed_env: SERVICE_ENV.signingSeed,
  retired_keys: SERVICE_ENV.retiredKeys,
  sweep_minutes: SERVICE_ENV.sweepMinutes,
  settle_seconds: SERVICE_ENV.settleSeconds,
  source_timeout_seconds: SERVICE_ENV.sourceTimeoutSeconds,
};
/** Members that every feed needs, so that a missing one is that feed's problem. */
const REQUIRED = new Set(["methodology", "sources", "feed_start"]);
/** Variables that cannot hold for several feeds; every other one is the default of its member. */
const ONE_FEED_ONLY = ["methodology", "sources", "feed_title", "replaces"] as const;

type Entry = Record<string, string | number | string[] | object>;

/** Why `value` cannot be `member`, or null. Never quotes a value that could be a secret. */
function memberProblem(member: string, value: unknown): string | null {
  const variable = `CADF_${member.toUpperCase()}`;
  if (member === "signing_seed")
    return "signing_seed is a secret: keep it in an environment variable, and name that in signing_seed_env";
  if (!Object.hasOwn(MEMBERS, member))
    return (Object.values(SERVICE_ENV) as string[]).includes(variable)
      ? `${member} is the same for every feed: set ${variable}`
      : `unknown member ${member}`;
  if (member === "profiles")
    return Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim() !== "")
      ? null
      : "profiles must be a list of file names";
  if (member === "replaces") return isRecord(value) ? null : "replaces must be an object";
  if (/_(minutes|seconds)$/.test(member))
    return typeof value === "number" ? null : `${member} must be a number`;
  if (typeof value !== "string" || value.trim() === "") return `${member} must be a text`;
  if (member === "signing_seed_env" && (!/^[A-Za-z_]\w*$/.test(value) || HEX_SEED.test(value)))
    return "signing_seed_env must be the name of an environment variable";
  return null;
}

/**
 * The environment of a service of this one feed. `CADF_STATE_DIR` stays as it
 * is: a feed's `state_dir` is taken from it, once every feed is known.
 */
function envOf(env: Env, entry: Entry, resolved: (path: string) => string): Env {
  const out: Record<string, string | undefined> = { ...env };
  for (const member of ONE_FEED_ONLY) delete out[MEMBERS[member] as string];
  for (const [member, value] of Object.entries(entry)) {
    const variable = MEMBERS[member] as string;
    if (member === "state_dir") continue;
    if (member === "signing_seed_env") out[variable] = env[String(value)];
    else if (["methodology", "sources", "retired_keys"].includes(member))
      out[variable] = resolved(String(value));
    else out[variable] = member === "replaces" ? JSON.stringify(value) : String(value);
  }
  return out;
}

export interface FeedProblem {
  /** Null for a problem of what the feeds share. */
  feedId: string | null;
  text: string;
}

/** A problem of the configuration `envOf` made, as the reader of the file knows it; null when it is not the file's. */
function inFile(problem: string, entry: Entry): string | null {
  const variable = /CADF_[A-Z_]+/.exec(problem)?.[0] ?? "";
  const member = Object.keys(MEMBERS).find((m) => MEMBERS[m] === variable);
  if (member === undefined || !(member in entry || REQUIRED.has(member))) return null;
  const name = member === "signing_seed_env" ? String(entry[member]) : member;
  return problem.replace(variable, () => name);
}

interface FeedsFile {
  /** Each feed's configuration; its `stateDir` is `CADF_STATE_DIR`, which is not its own yet. */
  feeds: Map<string, ServiceConfig>;
  /** Each feed's `state_dir`. */
  stateDirs: Map<string, string | undefined>;
  problems: FeedProblem[];
}

function entriesOf(file: string): Record<string, unknown> {
  const body = nodeFiles.read(file);
  if (body === null) throw new Error(`${file} does not exist`);
  let value: unknown;
  try {
    value = parseStrictJson(new TextDecoder().decode(body), { numbers: "allow" });
  } catch (e) {
    throw new Error(`${file} is not strict JSON: ${errorText(e)}`);
  }
  const feeds = isRecord(value) && Object.keys(value).join() === "feeds" ? value.feeds : null;
  if (!isRecord(feeds) || Object.keys(feeds).length === 0)
    throw new Error(`${file} must be { "feeds": { "<feed_id>": { ... } } }, with a feed or more`);
  return feeds;
}

/**
 * Reads a feeds file, with every problem of it and of what the feeds take
 * from `env`. Paths in it are relative to it. Throws when it is not such a file.
 */
export function readFeedsFile(
  file: string,
  env: Env,
  provided: (feedId: string) => ProvidedParts = () => ({}),
): FeedsFile {
  const problems: FeedProblem[] = [];
  const feeds = new Map<string, ServiceConfig>();
  const stateDirs = new Map<string, string | undefined>();
  const resolved = (path: string) => resolve(dirname(file), path);
  for (const [feedId, raw] of Object.entries(entriesOf(file))) {
    const add = (text: string) => problems.push({ feedId, text });
    if (!FEED_ID_RE.test(feedId)) add("is not a feed id (SPEC 3)");
    if (RESERVED_FEED_IDS.has(feedId)) add("this feed id is reserved by the routes");
    if (!isRecord(raw)) {
      add("must be an object");
      continue;
    }
    const entry: Entry = {};
    for (const [member, value] of Object.entries(raw)) {
      const problem = memberProblem(member, value);
      if (problem === null) entry[member] = value as Entry[string];
      else add(problem);
    }
    const { config, problems: found } = readServiceConfig(
      envOf(env, entry, resolved),
      provided(feedId),
    );
    for (const text of found) {
      const own = inFile(text, entry);
      if (own === null) problems.push({ feedId: null, text });
      // One of the wrong type was named above; it is not missing.
      else if (!((own.split(" ")[0] as string) in raw) || (own.split(" ")[0] as string) in entry)
        add(own);
    }
    stateDirs.set(feedId, entry.state_dir as string | undefined);
    feeds.set(feedId, {
      ...config,
      ...(entry.profiles ? { profileFiles: (entry.profiles as string[]).map(resolved) } : {}),
    });
  }
  const seen = new Set<string>();
  // What the feeds share is wrong once, not once for each.
  const once = problems.filter((p) => p.feedId !== null || (!seen.has(p.text) && seen.add(p.text)));
  return { feeds, stateDirs, problems: once };
}

export function problemText({ feedId, text }: FeedProblem): string {
  return feedId === null ? text : `feed ${feedId}: ${text}`;
}

/** That an operator freeze of the methodology of `feedId` can take `name` from the feed `other`. */
export function freezeProblem(feedId: string, name: string, other: string): FeedProblem {
  return {
    feedId,
    text: `an operator freeze can give its methodology the name ${name}, which feed ${other} has; give one of them another`,
  };
}

/**
 * What stops these methodologies from being under one base URL, by the feed id
 * the file has for each. It needs no state, so `cadf check --feeds` and the
 * start of the service both ask it; `startFeeds` adds what the state shows.
 */
export function feedsProblems(methodologies: ReadonlyMap<string, Methodology>): FeedProblem[] {
  const names = new Map<string, string>();
  const problems: FeedProblem[] = [];
  for (const [feedId, { feed_id, name }] of methodologies) {
    if (feed_id !== feedId)
      problems.push({ feedId, text: `its methodology ${name} is of feed ${feed_id}` });
    const other = names.get(name);
    if (other !== undefined)
      problems.push({
        feedId,
        text: `its methodology has the name ${name}, as feed ${other}'s has; /methodology/<name> serves one`,
      });
    else names.set(name, feedId);
  }
  for (const [name, feedId] of names)
    for (const [taken, other] of names)
      if (feedId !== other && isFrozenName(name, taken))
        problems.push(freezeProblem(feedId, taken, other));
  return problems;
}

/**
 * Reads the configuration of several feeds: the file `CADF_FEEDS` names, and
 * the other variables for what the feeds share or do not set themselves. Throws
 * one `Error` that lists every problem. `provided` says, for each feed, which
 * parts the host gives `startFeeds` itself, as for `serviceConfigFromEnv`.
 */
export function feedsConfigFromEnv(
  env: Env,
  provided?: (feedId: string) => ProvidedParts,
): FeedsConfig {
  const named = env[SERVICE_ENV.feeds]?.trim();
  if (!named) throw new Error(`${SERVICE_ENV.feeds} is required: the JSON file of the feeds`);
  let read: FeedsFile;
  try {
    read = readFeedsFile(named, env, provided);
  } catch (e) {
    throw new Error(`${SERVICE_ENV.feeds}: ${errorText(e)}`);
  }
  const { feeds, stateDirs, problems } = read;
  throwProblems([
    ...ONE_FEED_ONLY.filter((member) => env[MEMBERS[member] as string]?.trim()).map(
      (member) =>
        `${MEMBERS[member]} is for a service of one feed: with ${SERVICE_ENV.feeds}, set ${member} of each feed in ${named}`,
    ),
    ...problems.map(problemText),
  ]);
  const { stateDir } = [...feeds.values()][0] as ServiceConfig;
  // A demo keeps nothing, so nothing is looked for. A host can give only some of the feeds a ledger.
  const kept = new Map([...stateDirs].filter(([feedId]) => feeds.get(feedId)?.demo === false));
  const dirs = feedStateDirs(stateDir, kept);
  return {
    stateDir,
    feeds: new Map(
      [...feeds].map(([feedId, config]) => [
        feedId,
        { ...config, stateDir: dirs.get(feedId) ?? stateDir },
      ]),
    ),
  };
}
