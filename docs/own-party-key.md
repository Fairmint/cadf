# Hold your party's key yourself

[Docs](README.md) › [Deploy a publisher](deploying.md) › Hold your party's key

Your Canton party can live on a participant that someone else runs while its key stays with you. Canton calls it an
external party. The participant prepares each transaction, `cadf` checks it and signs it, and the participant submits it.

```mermaid
sequenceDiagram
  participant you as Your cadf serve<br/>(the party's key)
  participant host as The host's participant
  you->>host: prepare this declaration
  host-->>you: the transaction
  Note over you: check every action in it,<br/>then sign its hash
  you->>host: the transaction and the signature
  host-->>you: the declaration on Canton
```

You need Node.js 22 or later, or the [Docker image](deploying.md#docker). You run no validator.

## What you and the host exchange

| You give the host | The host gives you |
| --- | --- |
| The party's name and public key (`cadf party new-key` prints the key) | The URL of its Ledger JSON API |
| If it asks for one, the SHA-256 of an access token that you made | The synchronizer id and the participant id, both `<name>::1220...` |

None of it is secret. **Never give anyone the party's seed**, the host included.

## Set it up

1. Install the package, with the two packages that read Canton transactions (the Docker image has them):

   ```sh
   npm install @fairmint/cadf @fairmint/canton-protocol @canton-network/core-ledger-proto
   ```

2. Make the key. Back the file up: with it lost, the party can never sign again.

   ```sh
   npx cadf party new-key party.seed
   ```

3. If the host takes a token of yours, make it and send only its hash:

   ```sh
   openssl rand -hex 32 > ledger.token
   printf %s "$(cat ledger.token)" | openssl dgst -sha256
   ```

4. Set what the host gave you, and create the party. The command prints its id:

   ```sh
   export CADF_LEDGER_JSON_API_URL=https://host.example.com/ledger
   export CADF_LEDGER_TOKEN="$(cat ledger.token)"
   export CADF_LEDGER_SYNCHRONIZER_ID='example-synchronizer::1220...'
   export CADF_LEDGER_PARTY_SEED="$(cat party.seed)"
   npx cadf party create example-publisher --participant 'example-participant::1220...'
   ```

5. Run the service with that party, and everything else as in [Deploy a publisher](deploying.md#run-it-for-real):

   ```sh
   export CADF_PUBLISHER_PARTY='example-publisher::1220...'
   export CADF_SIGNING_SEED="$(cat items.seed)"   # another key: it signs the feed's items
   npx cadf serve
   ```

6. Check the feed, its head on Canton included:

   ```sh
   npx cadf validate https://feed.example.com --since start --ledger
   ```

Try it on DevNet first, with a `feed_id` of its own. **Use another party key on each network:** what the key signs to
create the party names no network, so the host could create the same party on another one. Compare the synchronizer id with
a source other than the host, such as another validator of the network.

## What is checked before the key signs

The hash is computed again from the transaction, and every action in it is read, the declaration that a choice creates
included. The key signs only when the transaction does exactly one thing: the declaration your service decided, in every
field, by your party alone, on the released contract, on your synchronizer, now. Otherwise nothing is signed, and
the snapshot fails with `ledger_answer_invalid` ([Troubleshooting](troubleshooting.md#error-codes)). With
`CADF_LOG_ERROR_DETAIL=1` the log says what differed.

## What you still trust the host with

- **Service.** The host can delay or drop your declarations. It cannot change one.
- **Failures.** A signature stays valid for about a day, and each retry signs again. So a declaration or an observer change
  that the host reported as failed can still reach the ledger, even twice. Everything it writes this way is something your
  service decided. An observer change that lands late is recorded, and the next snapshot sets the observers you configured.
- **What it shows you.** The active declarations come from the host.
- **Its software.** The one participant that hosts a party confirms for it. One that ran altered software could write
  a declaration without your key. It could not make a feed that passes: the items are signed with your other key.

<details>
<summary>Keep the party's key in a KMS, or use the parts in your own code</summary>

`externalPartyLedger` takes any Ed25519 signer. The signer signs a 32-byte hash as its message.

<!-- prelude
import type { PartySigner } from "@fairmint/cadf/canton";
declare const kmsSigner: PartySigner;
-->
```ts
import { CantonDeclarationLedger, externalPartyLedger } from "@fairmint/cadf/canton";

const publisherParty = "example-publisher::1220...";
const api = await externalPartyLedger({
  url: "https://host.example.com/ledger",
  token: async () => process.env.CADF_LEDGER_TOKEN ?? null,
  party: publisherParty,
  signer: kmsSigner,
  synchronizerId: "example-synchronizer::1220...",
});
const ledger = new CantonDeclarationLedger({ api, publisherParty });
```

Give `ledger` to `startService` ([Extend the service](library.md#extend-the-service)). `createExternalParty` is what
`cadf party create` calls.

</details>

<details>
<summary>What the host has to offer</summary>

These requests of the Ledger JSON API v2 are all that `cadf` makes, so a host can put its own access control in front:

| Request | For |
| --- | --- |
| `POST /v2/parties/external/generate-topology`, `POST /v2/parties/external/allocate` | `cadf party create`, once |
| `GET /v2/state/ledger-end` | The host's time (the `Date` header) and the newest offset |
| `POST /v2/state/active-contracts` | The party's active declarations |
| `POST /v2/events/events-by-contract-id` | `cadf validate --ledger`, and each reader's check: the declarations of the log |
| `POST /v2/updates/update-by-offset` | Finding out whether a declaration whose answer was lost is there |
| `POST /v2/interactive-submission/prepare`, `POST /v2/interactive-submission/executeAndWaitForTransaction` | Each declaration |

The host gives the user behind these requests the right to act as the party, or has you name that user in
`CADF_LEDGER_USER_ID` before `cadf party create`.

An error must keep Canton's own code in the body (`DUPLICATE_COMMAND`, `CONTRACT_NOT_FOUND`): `cadf` recovers by it. The
participant must have vetted [the contract package](deploying.md#get-the-dar).

</details>

**Next:** [monitor the feed and back it up](deploying.md#monitoring).
