/** The signer, the ledger client and the alerts of a service whose host gives none. */
import { CantonDeclarationLedger, externalPartyLedger, jsonApiLedger } from "../canton/index.js";
import { type Env, LEDGER_ENV, partyKeyFromEnv, tokenFromEnv } from "../cli-env.js";
import { ed25519SeedSigner, mlDsa65SeedSigner, signingKeyIdFor } from "../core/index.js";
import { type Clock, type LedgerClient, MemoryLedger, type Signer } from "../publisher/index.js";
import { type AlertLog, type AlertSink, logAlertSink } from "../runtime/index.js";
import { SERVICE_ENV, type ServiceConfig } from "./config.js";

/** A signer over the configured seed, or over a fresh one for a demo. */
export async function seedSignerOf(
  config: Pick<ServiceConfig, "signingSeed" | "signingAlg">,
  feedId: string,
): Promise<Signer> {
  const seed = config.signingSeed ?? crypto.getRandomValues(new Uint8Array(32));
  const alg = config.signingAlg;
  const seedSigner = alg === "ml-dsa-65" ? mlDsa65SeedSigner : ed25519SeedSigner;
  const publicKey = await seedSigner("", seed).publicKey();
  return seedSigner(signingKeyIdFor(feedId, publicKey, alg), seed);
}

/**
 * Canton, as the `CADF_LEDGER_*` variables name it, or a ledger in memory for a demo. Rejects when the party's
 * key is not the publisher party's: a service must not start with a key that can sign nothing.
 */
export async function ledgerFromEnv(
  env: Env,
  publisherParty: string,
  clock: Clock,
  demo: boolean,
): Promise<LedgerClient> {
  if (demo) return new MemoryLedger(clock);
  const token = tokenFromEnv(env);
  const userId = env[LEDGER_ENV.userId]?.trim();
  const options = {
    url: env[LEDGER_ENV.url] ?? "",
    ...(token ? { token } : {}),
    ...(userId ? { userId } : {}),
  };
  const key = partyKeyFromEnv(env);
  const api = key
    ? await externalPartyLedger({
        ...options,
        party: publisherParty,
        signer: ed25519SeedSigner("", key.seed),
        synchronizerId: key.synchronizerId,
      })
    : jsonApiLedger(options);
  return new CantonDeclarationLedger({ api, publisherParty });
}

/** The default alerts: safe log lines, and once, on the first failure, how to see more. */
export function defaultAlerts(log: AlertLog, errorDetail: boolean): AlertSink {
  const sink = logAlertSink(log, { errorDetail });
  let hinted = errorDetail;
  const hint = () => {
    if (hinted) return;
    hinted = true;
    log.info(
      `cadf: the log names a failure and leaves its message out, because it can quote source data. Set ${SERVICE_ENV.logErrorDetail}=1 to log messages and waiting reasons, where the log is as restricted as that data`,
    );
  };
  return {
    ...sink,
    failed(what, error) {
      sink.failed(what, error);
      hint();
    },
    waiting(asOf, reason, error) {
      sink.waiting(asOf, reason, error);
      hint();
    },
  };
}
