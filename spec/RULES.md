# Release rule parts

Status: **draft**, for CADF 0.6. This page defines the optional rule parts of
[SPEC section 4.3](SPEC.md#43-release-rules) that change a value. Read it
when you publish with one of them, or when you review a publisher that does.
A publisher that uses none of them, and every reader, can skip it.

| Part | On | Effect |
| --- | --- | --- |
| `large_change_holdout` | Points | A contributor whose change exceeds a threshold keeps counting at its earlier value, unless it is disclosed |
| `max_share` | Points | A contributor above this share of the total is held out the same way |
| `min_contributors` | Points and flows | A value moves only when at least this many contributors changed it |
| `round_down` | Points | The value is rounded down to a multiple |
| `never_decrease` | Points | A lower value keeps the last published one |

The arithmetic is exact: nothing is rounded but in step 5.
[`../vectors/rules.json`](../vectors/rules.json) has cases for these steps.

## A point

These steps give the value of a new release from the **true value** (what the
source computed for `value_as_of`) and the rule.

The **last release** is the series' newest release in an earlier snapshot, in
its latest revision when this one is decided. One that was withdrawn (SPEC
section 8) does not count. A release keeps, besides its
value, the **counted value** of each contributor: what that contributor added
to the published total. These are restricted data and are never published.

1. **Contributors.** When none of `large_change_holdout`, `max_share` and
   `min_contributors` is on, the total is the true value: go to step 5.
   Otherwise the source must give each contributor's value; when it does not,
   the point is held or left out. Take every contributor the source gave,
   each once, and every contributor of the last release's counted values. For
   contributor i:
   - `v[i]` is its value now, 0 when the source no longer gives it;
   - `c[i]` is its counted value in the last release, 0 when it has none;
   - `n[i]`, the value to count now, starts as `v[i]`;
   - it is **exempt** when the source gives its disclosure (`public` or
     `agreed`) and `large_change_holdout.exempt` lists that disclosure.
2. **`large_change_holdout`.** Choose the threshold T from `steps`:
   - without `threshold_by`: the first step's `threshold`;
   - otherwise let W be the true value of the metric `threshold_by` names, in
     the same snapshot. T is the `threshold` of the last step whose
     `at_least` is not more than W, and of the first step when there is none;
   - when W is not known, or only an older one is: the smallest `threshold` of any step.

   For each contributor that is not exempt, when `v[i] - c[i] > T`, set
   `n[i] = c[i]`: the contributor is **held out**. The change is signed and
   the comparison strict: a rise of exactly T counts, and so does any fall.
3. **`max_share` F.** Repeat: let S be the sum of all `n[i]`, and stop when S
   is 0 or less. Take every contributor that is not exempt with
   `n[i] != c[i]` and `n[i] > F * S`, and stop when there is none. Set
   `n[i] = c[i]` for all of them, then repeat.
4. **`min_contributors` N.** When fewer than N contributors have
   `n[i] != c[i]`, the release has the last release's value and counted
   values, and step 5 does not run. A point that was never released stays
   absent.
5. **Sum, `round_down` S, `never_decrease`.** The total is the sum of all
   `n[i]`, or the true value when step 1 came straight here. `round_down`
   makes it the largest multiple of S that is not more than it (-12.5 becomes
   -20 when S is 10). When the result is less than the last release's value, `never_decrease`
   publishes the last release's value instead.

Unless step 4 kept the last release's, the counted values of this release are
the `n[i]`, whatever step 5 did; a contributor for which both `v[i]` and
`n[i]` are 0 is dropped. A release under a rule with none of the three parts
of step 1 keeps no counted values. A held item has the counted values of the
last release.

`value_as_of` advances with every release, also when a part kept the number.
So `value_as_of` does not reveal that a part fired.

What follows:

- On a first release every `c[i]` is 0. A holdout then leaves out every
  contributor above T that is not exempt, and `max_share` can leave out all
  of them, one round after another, and publish 0.
- A contributor whose value did not change is never held out, so it can stay
  above the share F.
- A contributor the source no longer gives has the value 0, which is a change
  like any other.
- A correction applies the same steps, with the last release before the
  snapshot it corrects.

In a `large_change_holdout`, the first step's `at_least` is `0`, each
`at_least` is more than the one before, and `threshold_by` names a point that
the methodology lists once, with no dimensions.

## A flow

`min_contributors` N is a gate on the whole period: it is released only when
at least N contributors have an amount other than zero in it. The other parts
are invalid on a flow.

A hold is visible, because the item repeats an old period. A publisher that
does not want to show that a gate held a value uses a longer `schedule`,
under which each period has enough activity.
