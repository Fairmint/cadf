/** `cadf party`: makes the key of a Canton party that the publisher holds itself, and the party (docs/own-party-key.md). */
import { writeFileSync } from "node:fs";
import {
  createExternalParty,
  externalPartyId,
  type PartySigner,
  partyKeyFingerprint,
} from "../canton/index.js";
import { type Env, HEX_SEED, LEDGER_ENV, PARTY_KEY_ENV, tokenFromEnv } from "../cli-env.js";
import { randomBytes, toBase64, toHex } from "../core/bytes.js";
import { ed25519SeedSigner } from "../core/signing.js";
import { errorText } from "../internal/util.js";
import { type CliOutput, type Command, UsageError } from "./command.js";
import { DOCS_URL, parseOptions } from "./options.js";

const HELP = `usage: cadf party new-key <file>
       cadf party show-key
       cadf party create <name> --participant <id>

For a publisher whose Canton party is hosted by someone else's participant, and which holds the
party's key itself. The key stays with you: only its public half and its signatures are sent.

  new-key <file>  make a key and write its seed to a new file that only you can read; prints the
                  public key. It never writes over a file. Back the seed up: a lost one can't be
                  made again, and the party is lost with it. Make one for each network
  show-key        print the public key and the fingerprint of the seed in ${PARTY_KEY_ENV.seed}
  create <name>   create the party <name>::<fingerprint> on the participant and print its id. What
                  the participant is about to register is checked before the key signs it

  --participant <id>  the participant that is to host the party, <name>::1220..., from whoever runs it

Environment:
  ${PARTY_KEY_ENV.seed}       the party's seed, 64 hex characters (show-key and create)
  ${PARTY_KEY_ENV.synchronizerId}  the synchronizer to create it on (create)
  ${LEDGER_ENV.url}     the participant's Ledger JSON API v2 (create), with the
                               credentials cadf validate --ledger takes (cadf validate --help)
  ${LEDGER_ENV.userId}          the participant user that gets the right to act as the party (create),
                               when the host does not grant it

Exit codes:
  0  done
  1  the participant could not be reached, refused, or answered something else than was asked
  2  not called as above, or the file exists or cannot be written

Example:
  cadf party new-key party.seed
  ${PARTY_KEY_ENV.seed}="$(cat party.seed)" cadf party create example-publisher --participant <id>

Guide: ${DOCS_URL}/own-party-key.md`;

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new UsageError(`${name} is required`);
  return value;
}

function signerFrom(env: Env): PartySigner {
  const seed = required(env, PARTY_KEY_ENV.seed);
  if (!HEX_SEED.test(seed))
    throw new UsageError(`${PARTY_KEY_ENV.seed} must be 64 hex characters (a 32-byte seed)`);
  return ed25519SeedSigner("", Uint8Array.from(Buffer.from(seed, "hex")));
}

async function printKey(signer: PartySigner, out: CliOutput): Promise<number> {
  const publicKey = await signer.publicKey();
  out.stdout(
    `public key (base64)  ${toBase64(publicKey)}\nfingerprint          ${partyKeyFingerprint(publicKey)}\n`,
  );
  return 0;
}

async function newKey(file: string, out: CliOutput): Promise<number> {
  const seed = randomBytes(32);
  try {
    // `wx`: a seed that is already there is a party's, and is never written over.
    writeFileSync(file, `${toHex(seed)}\n`, { flag: "wx", mode: 0o600 });
  } catch (e) {
    throw new UsageError(`${file} could not be made: ${errorText(e)}`);
  }
  out.stderr(`wrote the party's seed to ${file}: keep it secret, and keep a backup\n`);
  return printKey(ed25519SeedSigner("", seed), out);
}

async function create(
  name: string,
  participantId: string | undefined,
  env: Env,
  out: CliOutput,
): Promise<number> {
  if (participantId === undefined) throw new UsageError("--participant <id> is required");
  const url = required(env, LEDGER_ENV.url);
  const synchronizerId = required(env, PARTY_KEY_ENV.synchronizerId);
  const signer = signerFrom(env);
  const userId = env[LEDGER_ENV.userId]?.trim();
  let token: ReturnType<typeof tokenFromEnv>;
  try {
    token = tokenFromEnv(env);
    externalPartyId(name, await signer.publicKey());
  } catch (e) {
    throw new UsageError(errorText(e));
  }
  try {
    const party = await createExternalParty({
      url,
      name,
      signer,
      synchronizerId,
      participantId,
      ...(token ? { token } : {}),
      ...(userId ? { userId } : {}),
    });
    out.stdout(`${party}\n`);
    return 0;
  } catch (e) {
    out.stderr(`the party was not created: ${errorText(e)}\n`);
    return 1;
  }
}

async function run(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
  const { positionals, values } = parseOptions(argv, { participant: { type: "string" } });
  const [action, argument, ...rest] = positionals;
  if (rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`);
  if (action !== "create" && values.participant !== undefined)
    throw new UsageError("--participant goes with cadf party create");
  if (action === "new-key" && argument !== undefined) return newKey(argument, out);
  if (action === "show-key" && argument === undefined) return printKey(signerFrom(env), out);
  if (action === "create" && argument !== undefined)
    return create(argument, values.participant, env, out);
  throw new UsageError("say new-key <file>, show-key, or create <name> --participant <id>");
}

export const partyCommand: Command = {
  name: "party",
  summary: "make the key and the Canton party of a publisher that holds its own key",
  help: HELP,
  run,
};
