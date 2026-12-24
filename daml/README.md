# CadfDeclaration

The on-ledger anchor of a CADF snapshot: one Daml template, `Cadf.Declaration:CadfDeclaration`,
with a nonconsuming check choice (`CadfDeclaration_Check`), an advance choice
(`CadfDeclaration_Advance`), two observer choices (`CadfDeclaration_AddObservers`,
`CadfDeclaration_RemoveObservers`) and no dependency beyond `daml-prim` and `daml-stdlib`, so the
DAR is small and vets on any participant. Section 6 of the
[CADF specification](../spec/SPEC.md#6-declaration-and-anchor) says how a publisher fills it.

## Layout

| Path | What |
| --- | --- |
| `daml.yaml`, `daml/Cadf/Declaration.daml` | The contract package `cadf-declaration`. This is the DAR publishers upload |
| `test/` | `cadf-declaration-test`: Daml Script tests. It depends on `daml-script` and on the contract DAR, so the contract DAR does not |
| `multi-package.yaml` | Builds the contract and `test/` with `dpm build --all` |

## Fields

| Field | Type | Rule |
| --- | --- | --- |
| `publisher` | `Party` | Sole signatory |
| `observers` | `[Party]` | Observers, no duplicates, never the publisher. Each observer's participant must vet this package first |
| `feedId` | `Text` | Non-empty |
| `asOf` | `Time` | The instant the snapshot describes |
| `specVersion` | `Text` | For example `0.4` |
| `profiles` | `[Text]` | For example `["equity/0.1"]` |
| `methodologyHash` | `Text` | 64 lowercase hexadecimal characters |
| `mode` | `Mode` (`Root` or `Full`) | |
| `merkleRoot` | `Text` | 64 lowercase hexadecimal characters |
| `items` | `[Text]` | Empty in `Root` mode, non-empty in `Full` mode |
| `signingKeyId` | `Text` | Key that signs the served items |
| `revision` | `Int` | The snapshot's revision, from 1; `1` exactly when `supersedes` is none |
| `supersedes` | `Optional (ContractId CadfDeclaration)` | Set on a correction |
| `history` | `History` | The feed's log as of this declaration; at least one entry, root 64 lowercase hexadecimal characters; a log of more than one entry names its `previous`, a log of one names none |

`History` has `size` (entries in the log, this declaration's included), `root` (the log's
RFC 6962 root over every snapshot root of the feed, in order, this declaration's last) and
`previous` (the declaration this one follows in the log; none for a feed's first declaration).
An observer change copies `history` unchanged.

Every snapshot stays confirmable on the ledger for the life of the feed through the feed's one
active declaration, its head, whose log commits to every earlier snapshot root. Every earlier
declaration is archived by the choice that followed it.

## Advance choice

`choice CadfDeclaration_Advance : ContractId CadfDeclaration with snapshot : Snapshot`, controlled
by the publisher, archives the declaration and creates the next one in the same transaction. The
argument carries only what changes from one snapshot to the next (`asOf`, `specVersion`,
`profiles`, `methodologyHash`, `mode`, `merkleRoot`, `items`, `signingKeyId`, `revision`,
`supersedes`, and the new log root `logRoot`). The choice copies `publisher`, `observers` and
`feedId`, and builds the history itself: one entry longer, root `logRoot`, `previous` the
declaration being advanced. An advance therefore cannot switch publisher, feed or observers, and
makes the log exactly one entry longer. The ledger does not check what the entry is: a wrong or repeated one
gives a log root the validator refuses. Conflict detection lets only one transaction
archive a declaration, so each has one successor.

The choice is consuming on purpose. A consuming exercise shows its whole transaction to the
contract's observers, so each observer sees the new declaration created under the checked advance
of the one it follows. Without the choice node an observer would see an archive and a create it
could not tell from a direct create by the publisher.

## Observer choices

`choice CadfDeclaration_AddObservers : ContractId CadfDeclaration with added : [Party]` and
`choice CadfDeclaration_RemoveObservers : ContractId CadfDeclaration with removed : [Party]`,
controlled by the publisher, archive the declaration and create a copy with the observers
changed, every other field unchanged, `history` included. An addition appends parties that are not
yet observers; a removal drops parties that are. Neither accepts an empty list. The copy adds no
entry to the log; the next declaration names the copy as `previous`.

The two are separate choices so that a party being dropped never sees what replaces it. A
consuming exercise shows the whole transaction to the contract's observers, the dropped one
included: the removal shows it the remaining observers and nothing after. A publisher that
replaces an observer removes first, then adds in a later transaction, and advances only after the
removal, so the dropped observer sees no later snapshot.

The log's root is not checked on the ledger: building and checking RFC 6962 trees is the
validator's job, against the archived snapshots. The choices check each step they make: the next
declaration links back to the one it follows, its log is one entry longer, and the one it follows
is archived. The `ensure` clause refuses a log of more than one entry without a `previous`. Nothing
stops the publisher, as sole signatory, from creating a declaration directly that names the head as
`previous` while the head stays active (contract keys, where Canton has them, are not unique, so they would not prevent it), so a second chain for the same feed is still possible on the ledger. One
log per feed is a publisher rule; validators check it off the ledger (a declaration followed twice
is a fork).

## Check choice

`nonconsuming choice CadfDeclaration_Check : CadfDeclaration with checker : Party`, controlled by
`checker`, returns the declaration (`this`) and creates, archives and changes nothing.

Daml lets only a stakeholder fetch a contract, so without a choice a party that is neither the
publisher nor an observer could do nothing with a declaration, even holding its created-event
blob. With it, any party hosted on a participant connected to the declaration's synchronizer
exercises the check with the declaration as an explicitly disclosed contract (the archive's
`created_event_blob`, and its `template_id` and `synchronizer_id` when served). The publisher is
the signatory, so its participant confirms the exercise, and refuses it unless the declaration
is active; the submitting participant also checks that the blob authenticates against the
contract id. A successful check therefore shows that the publisher's participant vouches
for this declaration now: it exists, is active at that point and holds the returned fields. It does not
show when it was created, or that the feed has no other.

What a check costs and shows:

- It is a ledger transaction: the checker's participant pays its traffic.
- The participants of the checker and of the publisher must both vet the released version the
  check pins by package id (0.6.0): the exercise runs with that package, and the publisher's
  participant confirms it. A checker never relies on the package name alone, which would run whatever version
  the participants prefer: it sends the package id as its package selection preference and checks
  the exercised event's package. Observers are not informees of the check, so their participants
  need not.
- The publisher is an informee of every check: its participant sees which party checked, and
  when.

[VERIFY, "Check a declaration on Canton"](../spec/VERIFY.md#check-a-declaration-on-canton) gives
the exact Ledger JSON API request; `cadf validate --ledger --disclosure` sends it.

## Build and test

Install `dpm` with the SDK version in `daml.yaml`
(`curl -sSfL https://get.digitalasset.com/install/install.sh | sh -s 3.4.11`; Java 17 or later
runs the tests), then:

```bash
dpm build --all             # from this directory
(cd test && dpm test)       # Daml Script tests
sha256sum .daml/dist/cadf-declaration-0.6.0.dar
dpm inspect-dar --json .daml/dist/cadf-declaration-0.6.0.dar | jq -r .main_package_id
```

The build is reproducible: the same source and SDK version give the same bytes, so a rebuild must
match the SHA-256 recorded in the specification. Any source or SDK change gives a new package id;
release it as a new version that upgrades this one (smart contract upgrade: new fields only as
trailing `Optional` fields, new choices and new data types allowed), never as a replacement under
the same version. The version after 0.6.0 adds `upgrades: <the 0.6.0 DAR>` to
`daml.yaml`, with `-Werror=upgraded-template-expression-changed`, so that the build checks it, and a
test that advances a declaration of 0.6.0 under it. When a feed moves to it is in
[SPEC 15](../spec/SPEC.md#15-reference-contract). 0.6.0 itself is a new start, not an upgrade of
0.5.0.

## Released DAR

CI rebuilds the DAR on every push and fails unless its SHA-256 and package id are recorded here.

| Version | File | SHA-256 | Package id |
| --- | --- | --- | --- |
| 0.6.0 | `cadf-declaration-0.6.0.dar` | `8861c9131ca98d09451ce68d5107a82aa097b8f9c48a60dde37a1183c4a590eb` | `b5cf36307ef2aa0cc28c74fa6c54abd7f8a46ad09cec962f2db063acb9a9666f` |

A publisher vets this DAR on its participant, and so does every observer. Download it from the
[GitHub release](https://github.com/Fairmint/cadf/releases) tagged `daml-v0.6.0`, check it with
`sha256sum -c SHA256SUMS`, and upload it. If that release is not there yet, build the DAR as above:
the bytes, and so the SHA-256 and package id in the table, are the same.

0.6.0 is not a smart contract upgrade of 0.5.0. A feed still on 0.5.0 archives its declarations,
unvets 0.5.0 and starts again under 0.6.0 with the same feed id
([The history log](../docs/history-log.md#retiring-a-release-that-is-not-an-upgrade)).

The validator recognizes the release by this package id (`DECLARATION_RELEASES`,
`src/internal/protocol.ts`), and `bun run daml-js` refuses a build that is not listed here. It is
the release publishers vet, create with and pin as their package selection preference.

A tag `daml-v<version>` attaches the DAR and a `SHA256SUMS` file to the GitHub release
([`../.github/workflows/daml.yml`](../.github/workflows/daml.yml)).
