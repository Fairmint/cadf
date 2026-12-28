/** One feed of the service: the checks before it is published or served, its job, and what its routes answer from. */
import { LEDGER_ENV, PARTY_KEY_ENV, partyKeyFromEnv } from "../cli-env.js";
import { toBase64 } from "../core/bytes.js";
import { ed25519SeedSigner } from "../core/signing.js";
import type { SigningKey } from "../core/types.js";
import { isoSeconds } from "../internal/time.js";
import {
  assertMethodologyName,
  assertSeriesKept,
  type Clock,
  type LedgerClient,
  type Methodology,
  type MetricSourceRegistry,
  type PublisherContext,
  parseMethodology,
  type Signer,
} from "../publisher/index.js";
import {
  type AlertLog,
  effectiveMethodologyAt,
  type JobDeps,
  methodologyWithHash,
} from "../runtime/index.js";
import {
  type ActiveKey,
  bundledMethodologyFrom,
  DEFAULT_PAGE_SIZE,
  type FeedServerContext,
  feedUrls,
} from "../server/index.js";
import { DEFAULT_SOURCE_TIMEOUT_SECONDS, type ServiceConfig } from "./config.js";
import { nodeFiles } from "./files.js";
import type { StartOptions } from "./options.js";
import { defaultAlerts, ledgerFromEnv, seedSignerOf } from "./parts.js";
import { assertKeysKnown, readRetiredKeys, saveKey } from "./signing-keys.js";
import { checkProfiles, logTimes, profilesWith, warnUnknownFreezes } from "./start-checks.js";
import { fileState, memoryState, type ServiceState } from "./state.js";
import { type ServiceFile, writeServiceFile } from "./state-dir.js";

/** The methodology file of `config`, checked by itself and against its profile. */
export function readFeedMethodology(config: ServiceConfig, log: AlertLog): Methodology {
  const file = nodeFiles.read(config.methodologyFile);
  if (file === null) throw new Error(`${config.methodologyFile} does not exist`);
  const methodology = parseMethodology(new TextDecoder().decode(file));
  checkProfiles(methodology, profilesWith(nodeFiles, config.profileFiles ?? []), log);
  return methodology;
}

/** A feed whose checks passed: what the service publishes and serves it with. */
export interface Feed {
  config: ServiceConfig;
  options: StartOptions;
  clock: Clock;
  methodology: Methodology;
  /** Asked at each run: a service of several feeds may open a feed's sources after its start. */
  sources: () => MetricSourceRegistry;
  state: ServiceState;
  signer: Signer;
  active: ActiveKey;
  configuredKeys: SigningKey[];
  publisherParty: string;
  ledger: LedgerClient;
}

/** Runs the checks that need the state directory and the signer. Publishes nothing. */
export async function prepareFeed(
  config: ServiceConfig,
  options: StartOptions,
  clock: Clock,
  methodology: Methodology,
  sources: () => MetricSourceRegistry,
): Promise<Feed> {
  const { log } = options;
  const { demo, stateDir } = config;
  if (demo)
    log.warn(
      "no ledger configured: demo mode, nothing is anchored on Canton or kept after a restart",
      { variable: LEDGER_ENV.url },
    );
  const state = demo
    ? memoryState(methodology, clock, options)
    : await fileState(stateDir, methodology, clock, options);
  await assertMethodologyName(state.archive, methodology);
  await assertSeriesKept(state.storage.store, methodology);
  await warnUnknownFreezes(methodology, state.freezes, log);

  const feedId = methodology.feed_id;
  const signer = options.signer ?? (await seedSignerOf(config, feedId));
  const publicKey = toBase64(await signer.publicKey());
  const partyKey = demo || options.ledger ? null : partyKeyFromEnv(options.env);
  if (partyKey && publicKey === toBase64(await ed25519SeedSigner("", partyKey.seed).publicKey()))
    throw new Error(`${PARTY_KEY_ENV.seed} must be another key than the one that signs the items`);
  const active: ActiveKey = { keyId: signer.keyId, alg: signer.alg, publicKey };
  const configuredKeys = [
    ...(config.retiredKeysFile ? readRetiredKeys(nodeFiles, config.retiredKeysFile) : []),
    ...(options.configuredKeys ?? []),
  ];
  const saved = demo ? null : { ops: nodeFiles, stateDir };
  const now = clock.now();
  await assertKeysKnown({
    feedId,
    active,
    configured: configuredKeys,
    ...state.storage,
    saved,
    now: isoSeconds(now),
  });
  logTimes(config, now, log);
  const publisherParty = config.publisherParty ?? `demo-publisher::1220${"0".repeat(64)}`;
  const ledger = options.ledger ?? (await ledgerFromEnv(options.env, publisherParty, clock, demo));
  return {
    config,
    options,
    clock,
    methodology,
    sources,
    state,
    signer,
    active,
    configuredKeys,
    publisherParty,
    ledger,
  };
}

/** Writes what the feed now runs with, for the operator commands and a later key change. */
export async function saveStart(feed: Feed): Promise<void> {
  const { config, options, clock, methodology, active } = feed;
  if (config.demo) return;
  await saveKey(nodeFiles, config.stateDir, active);
  const file: ServiceFile = {
    methodology,
    sweepMinutes: config.sweepMinutes,
    takesCorrections: !options.corrections,
    takesFreezes: !options.freezes,
    fileStore: !options.storage,
  };
  await writeServiceFile(nodeFiles, config.stateDir, file, clock.now());
}

export function jobDepsOf(feed: Feed, signal: AbortSignal): JobDeps {
  const { config, options, clock, methodology, sources, state, signer, publisherParty, ledger } =
    feed;
  const timeout = config.sourceTimeoutSeconds ?? DEFAULT_SOURCE_TIMEOUT_SECONDS;
  const publisher: PublisherContext["config"] = {
    network: config.network,
    mode: config.mode,
    padToTreeSize: 0,
    methodologyUrl: feedUrls(config.baseUrl, methodology.feed_id).methodology,
    observers: config.observers,
    publisherParty,
    schedule: config.schedule,
    ...(timeout > 0 ? { sourceTimeoutMs: timeout * 1000 } : {}),
  };
  const adapters: Omit<PublisherContext["adapters"], "sources"> = {
    store: state.storage.store,
    ledger,
    signer,
    archive: state.archive,
    clock,
  };
  return {
    methodology,
    // A freeze made to get a stuck snapshot going must hold for that snapshot too.
    effectiveMethodology: effectiveMethodologyAt(state.freezes, methodology, {
      includeCurrent: true,
    }),
    methodologyFor: methodologyWithHash(state.freezes, methodology, state.earlier),
    context: (m) => ({
      methodology: m,
      config: publisher,
      adapters: { ...adapters, sources: sources() },
    }),
    alerts: options.alerts ?? defaultAlerts(options.log, config.logErrorDetail === true),
    corrections: state.corrections,
    signal,
  };
}

/** What the service does, in words, for a publisher that says nothing else. */
const policyOf = ({ every, from }: ServiceConfig["schedule"]) =>
  `One snapshot every ${every}, from ${from}.`;

/** What the public routes of the feed answer from. */
export function serverContextOf(feed: Feed): FeedServerContext {
  const { config, clock, methodology, state, active, configuredKeys, publisherParty } = feed;
  return {
    config: {
      network: config.network,
      publisher: { partyId: publisherParty, displayName: config.displayName, cnsName: null },
      feedTitle: config.feedTitle ?? methodology.name,
      ...(config.access ? { access: config.access } : {}),
      updatePolicy: config.updatePolicy ?? policyOf(config.schedule),
      ...(config.maxInterval ? { maxInterval: config.maxInterval } : {}),
      ...(config.replaces ? { replaces: config.replaces } : {}),
      mode: config.mode,
      observers: config.observers,
      configuredKeys,
      pageSize: DEFAULT_PAGE_SIZE,
      settleSeconds: config.settleSeconds,
    },
    bundled: bundledMethodologyFrom(methodology),
    reader: state.storage.reader,
    archive: state.archive,
    activeKey: async () => active,
    baseUrl: config.baseUrl,
    feedStart: config.schedule.from,
    now: () => clock.now(),
  };
}
