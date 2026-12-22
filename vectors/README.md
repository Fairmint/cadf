# CADF test vectors

Files a second implementation checks itself against. Section numbers are
those of [`../spec/SPEC.md`](../spec/SPEC.md); step numbers are those of
[`../spec/VERIFY.md`](../spec/VERIFY.md). The reference library computes the
same values, and `test/vectors.test.ts` recomputes the hashes, ids, orders,
paths and rule results with code written from the text.

`bun run vectors` writes every file. Salts and keys come from fixed labels,
so the output never changes unless the standard's text or a case does. The
signing keys are published here: never sign a real feed with one.

In every file:

- `description` says in one paragraph what the file holds.
- A `name` that starts with a check, such as `S2: a gap`, is a case that
  breaks that check. One that starts with `valid:` breaks none, and one that
  starts with `not checked:` is a case a validator cannot decide from what
  it read.
- `errors` and `warnings` are the texts of VERIFY. `checks` names the check
  of each error in `flows.json`, and of each warning in `points.json`, in the
  same order. The warnings of `flows.json` say what was not checked, so no
  check is named for them. The checks are normative and the texts are
  informative (section 14): compare `checks` when your messages differ.

## `canonical-json.json`

RFC 8785 canonical JSON as CADF uses it (section 1).

| Member | Input | Expected |
| --- | --- | --- |
| `cases` | `input`, JSON text | `canonical`, and `canonical_sha256` of its UTF-8 bytes |
| `rejects` | `input`, JSON text | A strict parser refuses it |

## `merkle.json`

Leaf and node hashes and inclusion paths (sections 5.2, 5.4 and 5.5).

| Member | Input | Expected |
| --- | --- | --- |
| `leaves` | `salt`, `data_utf8` | `leaf_hash` |
| `padding_leaf` | `salt`, with no data | `leaf_hash` |
| `trees` | The first `tree_size` leaves | `root`, and the `paths` of every leaf |

## `snapshot.json`

One root-mode snapshot, committed, anchored and signed with Ed25519
(sections 3 to 7).

| Member | Input | Expected |
| --- | --- | --- |
| `methodology` | The `file` it names | `sha256` of its canonical JSON |
| `leaves`, `padding` | Each `hashed_item` and `salt` | `hashed_text`, `leaf_hash`, `leaf_index`, `inclusion_path`, and over all of them `root` and `tree_size` |
| `served_items` | `item`, with `key` | It passes [Check an item](../spec/VERIFY.md#check-an-item), steps 1 to 6 (the file gives no validity for `key`: take it as valid at `record_time`); `signing_input_sha256` is the hash of the signed bytes |
| `non_canonical_base64` | `value` in place of `field` | A verifier refuses it |

## `correction.json`

A correction of one item of `snapshot.json`: revision 2 of the same date
(section 8). `leaf`, `root` and `served_item` are checked as above;
`replaces` and `supersedes` name what it corrects.

## `items.json`

Item ids and leaf order with dimensions, full mode, and items to refuse
(sections 3.1, 5.3, 5.6 and 7).

| Member | Input | Expected |
| --- | --- | --- |
| `item_ids` | `feed_id`, `metric`, `dimensions`, `date`, `revision` | `item_id` |
| `key` | `public_key`, with the file's `feed_id` | `key_id` |
| `snapshot` | `entries`, the declaration's items in full mode | `leaf_hashes`, `root`, `tree_size` |
| `snapshot.served_items` | `item`, with `key` and `methodology` | It passes Check an item, steps 1 to 8, 10 and 11 |
| `rejects` | `item`, with `key` and `methodology` | It fails exactly `steps` of Check an item |

## `ml-dsa-65.json`

The first item of `snapshot.json`, signed with ML-DSA-65 (section 7).

| Member | Input | Expected |
| --- | --- | --- |
| `served_item` | `item`, with `key` | It verifies; the signature is reproduced from `seed_hex` with the deterministic variant |
| `reject` | `signature` or `public_key` in place of the item's | A verifier refuses the item |

## `log.json`

The history log (section 5.7).

| Member | Input | Expected |
| --- | --- | --- |
| `entries` | `as_of`, `revision`, `merkle_root`, with the file's `feed_id` | `entry_bytes_utf8`, `leaf_hash` |
| `logs` | The first `size` entries | `root`, and the `paths` of every entry |
| `consistency` | Sizes `m` and `n` | `first`, `second`, `proof` |
| `consistency_rejects`, `inclusion_rejects` | A proof or path | It does not verify |
| `entry_rejects` | An entry's members | No entry is built from them |

## `flows.json`

Methodologies, items and series of flows (sections 3.3, 4.4, 8 and 9.6).

| Member | Input | Expected |
| --- | --- | --- |
| `methodology_checks` | `methodology` | `errors` of M1 to M3, and their `checks` |
| `item_checks` | `item`, `replaced` for a correction, with the file's `methodology` | `errors` of I1 to I5, and their `checks` |
| `series_checks` | `archives` by date, `snapshot_dates` when the log is known, `methodology` and `methodology_versions` by URL | `errors` of S1 to S9 and their `checks`, and `warnings`: the series not checked |
| `reading_checks` | `items` a reader holds | `periods`, and `sums` over ranges (`null`: the range is refused) |

## `points.json`

Series of points (sections 4.1, 4.2 and 8).

| Member | Input | Expected |
| --- | --- | --- |
| `series_checks` | `archives` by date, `snapshot_dates`, `methodologies` by URL | `warnings` of P1 to P6, and their `checks` |

## `rules.json`

What a point's rule publishes on one snapshot (section 4.5). A publisher, or
a reviewer who replays its decisions
([Recompute a value](../spec/VERIFY.md#recompute-a-value), step 3), uses it.

| Member | Input | Expected |
| --- | --- | --- |
| `cases` | `date`, `rule`, `true_value`, `contributors`, `threshold_by_value`, `previous`, and the file's `released_at` | `expected`: `action`, the item's `value` and release members, each contributor's `counted` value, and who was `held_out` by which part (none when the release was stopped by `min_contributors`) |
