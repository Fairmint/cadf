/**
 * The rule vectors (`vectors/rules.json`): SPEC 4.5 for one point on one
 * snapshot, from a true value and contributors to the published value. The
 * expected results are stated here from the text, and generating the file
 * fails when the reference rule engine disagrees with them.
 */
import { canonicalize } from "../src/core/index.js";
import type {
  Contribution,
  Disclosure,
  MethodologyMetric,
  ReleaseRule,
} from "../src/publisher/types.js";
import { decideMetric, type RuleInput } from "../src/rules/engine.js";

const DAY = "2027-03-31";
const RELEASED_AT = "2027-04-01T00:31:00Z";

const OFF: ReleaseRule = {
  schedule: "daily",
  lag_days: "0",
  round_down: null,
  never_decrease: false,
  large_change_holdout: null,
  max_share: null,
  min_contributors: null,
  freeze: false,
};

/** `{ a: "100", b: ["40", "public"] }`: each contributor's value, and its disclosure when it has one. */
type Contributors = Record<string, string | [string, Disclosure]>;

function contributions(from: Contributors): Contribution[] {
  return Object.entries(from).map(([contributor_id, v]) =>
    typeof v === "string"
      ? { contributor_id, value: v, disclosure: null }
      : { contributor_id, value: v[0], disclosure: v[1] },
  );
}

interface Previous {
  value: string;
  value_as_of: string;
  released_at: string;
  counted: { contributor_id: string; value: string }[] | null;
}

/** The last release: `value`, and the counted value of each contributor. */
function released(value: string, counted?: Record<string, string>): Previous {
  return {
    value,
    value_as_of: "2027-03-30",
    released_at: "2027-03-31T00:31:00Z",
    counted: counted
      ? Object.entries(counted).map(([contributor_id, v]) => ({ contributor_id, value: v }))
      : null,
  };
}

interface Expected {
  action: "release" | "hold" | "absent";
  value: string | null;
  value_as_of: string | null;
  released_at: string | null;
  next_release_not_before: string | null;
  counted: { contributor_id: string; value: string }[] | null;
  held_out: { contributor_id: string; rule: string }[];
}

interface RuleCase {
  name: string;
  date: string;
  rule: ReleaseRule;
  true_value: string | null;
  contributors: Contribution[] | null;
  threshold_by_value: string | null;
  previous: Previous | null;
  expected: Expected;
}

const holdout = (threshold: string, exempt: Disclosure[] = ["public", "agreed"]) => ({
  threshold_by: null,
  steps: [{ at_least: "0", threshold }],
  exempt,
});
const stepped = {
  threshold_by: "example.com/widgets_total",
  steps: [
    { at_least: "0", threshold: "50" },
    { at_least: "1000", threshold: "20" },
    { at_least: "5000", threshold: "200" },
  ],
  exempt: [] as Disclosure[],
};

const sum = (from: Contributors): string =>
  String(Object.values(from).reduce((t, v) => t + Number(typeof v === "string" ? v : v[0]), 0));

/** One release day. `value` is the published value; the rest of a release follows from the rule. */
function onReleaseDay(
  name: string,
  rule: Partial<ReleaseRule>,
  input: {
    from?: Contributors;
    trueValue?: string;
    previous?: Previous;
    thresholdBy?: string;
    date?: string;
  },
  result: {
    value: string;
    counted?: Record<string, string>;
    heldOut?: Record<string, string>;
    valueAsOf?: string;
    next?: string;
  },
): RuleCase {
  return {
    name,
    date: input.date ?? DAY,
    rule: { ...OFF, ...rule },
    true_value: input.trueValue ?? sum(input.from ?? {}),
    contributors: input.from ? contributions(input.from) : null,
    threshold_by_value: input.thresholdBy ?? null,
    previous: input.previous ?? null,
    expected: {
      action: "release",
      value: result.value,
      value_as_of: result.valueAsOf ?? input.date ?? DAY,
      released_at: RELEASED_AT,
      next_release_not_before: result.next ?? "2027-04-02",
      counted: result.counted
        ? Object.entries(result.counted).map(([contributor_id, value]) => ({
            contributor_id,
            value,
          }))
        : null,
      held_out: Object.entries(result.heldOut ?? {}).map(([contributor_id, rule]) => ({
        contributor_id,
        rule,
      })),
    },
  };
}

/** A snapshot that holds the last release, or leaves the series out when there is none. */
function noRelease(
  name: string,
  rule: Partial<ReleaseRule>,
  input: {
    date?: string;
    trueValue: string | null;
    from?: Contributors;
    previous: Previous | null;
    next: string | null;
  },
): RuleCase {
  const p = input.previous;
  return {
    name,
    date: input.date ?? DAY,
    rule: { ...OFF, ...rule },
    true_value: input.trueValue,
    contributors: input.from ? contributions(input.from) : null,
    threshold_by_value: null,
    previous: p,
    expected: {
      action: p ? "hold" : "absent",
      value: p?.value ?? null,
      value_as_of: p?.value_as_of ?? null,
      released_at: p?.released_at ?? null,
      next_release_not_before: p ? input.next : null,
      counted: p?.counted ?? null,
      held_out: [],
    },
  };
}

const cases: RuleCase[] = [
  /* When a point releases, holds or is absent */
  onReleaseDay(
    "a daily point releases its true value",
    {},
    { trueValue: "340", previous: released("350") },
    { value: "340" },
  ),
  onReleaseDay(
    "lag_days: value_as_of is the date the value is for",
    { lag_days: "2" },
    { trueValue: "340" },
    { value: "340", valueAsOf: "2027-03-29" },
  ),
  onReleaseDay(
    "quarter_start on the quarter's last day: the next release is a quarter on",
    { schedule: "quarter_start" },
    { trueValue: "340" },
    { value: "340", next: "2027-07-01" },
  ),
  noRelease(
    "quarter_start on the day before: held, and the next release is two days on",
    { schedule: "quarter_start" },
    {
      date: "2027-03-30",
      trueValue: "340",
      previous: {
        ...released("300"),
        value_as_of: "2026-12-31",
        released_at: "2027-01-01T00:31:00Z",
      },
      next: "2027-04-01",
    },
  ),
  noRelease(
    "frozen: held on a release day, with no next release",
    { freeze: true },
    { trueValue: "340", previous: released("300"), next: null },
  ),
  noRelease(
    "no true value for the value date: held on a release day",
    {},
    { trueValue: null, previous: released("300"), next: "2027-04-02" },
  ),
  noRelease(
    "a rule that needs contributors, and none were given: held",
    { max_share: "0.3" },
    { trueValue: "340", previous: released("300", { a: "300" }), next: "2027-04-02" },
  ),
  noRelease(
    "frozen before the first release: absent",
    { freeze: true },
    { trueValue: "340", previous: null, next: null },
  ),

  /* round_down and never_decrease */
  onReleaseDay(
    "round_down: to a multiple of S",
    { round_down: "1000" },
    { trueValue: "12999.5" },
    { value: "12000" },
  ),
  onReleaseDay(
    "round_down: a negative value goes toward negative infinity",
    { round_down: "10" },
    { trueValue: "-12.5" },
    { value: "-20" },
  ),
  onReleaseDay(
    "never_decrease: a lower value keeps the last published one, with a new value_as_of",
    { never_decrease: true },
    { trueValue: "3", previous: released("100") },
    { value: "100" },
  ),
  onReleaseDay(
    "never_decrease compares after round_down",
    { round_down: "10", never_decrease: true },
    { trueValue: "109", previous: released("105") },
    { value: "105" },
  ),

  /* large_change_holdout */
  onReleaseDay(
    "large_change_holdout: a rise above the threshold counts at the value before",
    { large_change_holdout: holdout("50") },
    { from: { a: "100", b: "91" }, previous: released("80", { a: "40", b: "40" }) },
    { value: "80", counted: { a: "40", b: "40" }, heldOut: both("a", "b", "large_change_holdout") },
  ),
  onReleaseDay(
    "large_change_holdout: a rise of exactly the threshold counts",
    { large_change_holdout: holdout("50") },
    { from: { a: "90" }, previous: released("40", { a: "40" }) },
    { value: "90", counted: { a: "90" } },
  ),
  onReleaseDay(
    "large_change_holdout: a fall counts at once, whatever its size",
    { large_change_holdout: holdout("50") },
    { from: { a: "10" }, previous: released("400", { a: "400" }) },
    { value: "10", counted: { a: "10" } },
  ),
  onReleaseDay(
    "large_change_holdout: a contributor no longer given counts as 0 at once",
    { large_change_holdout: holdout("50") },
    { from: { a: "40" }, previous: released("440", { a: "40", b: "400" }) },
    { value: "40", counted: { a: "40" } },
  ),
  onReleaseDay(
    "large_change_holdout: a first release starts every contributor from 0",
    { large_change_holdout: holdout("50") },
    { from: { a: "100", b: "30" } },
    { value: "30", counted: { a: "0", b: "30" }, heldOut: { a: "large_change_holdout" } },
  ),
  onReleaseDay(
    "large_change_holdout: a disclosure in `exempt` counts in full, one that is not in it does not",
    { large_change_holdout: holdout("50", ["public"]) },
    { from: { a: ["100", "public"], b: ["100", "agreed"] } },
    { value: "100", counted: { a: "100", b: "0" }, heldOut: { b: "large_change_holdout" } },
  ),
  onReleaseDay(
    "large_change_holdout: the last step whose at_least the threshold_by value reaches",
    { large_change_holdout: stepped },
    { from: { a: "30", b: "15" }, thresholdBy: "1000" },
    { value: "15", counted: { a: "0", b: "15" }, heldOut: { a: "large_change_holdout" } },
  ),
  onReleaseDay(
    "large_change_holdout: the smallest threshold of any step when the threshold_by value is unknown",
    { large_change_holdout: stepped },
    { from: { a: "30", b: "20" } },
    { value: "20", counted: { a: "0", b: "20" }, heldOut: { a: "large_change_holdout" } },
  ),

  /* max_share */
  onReleaseDay(
    "max_share: a contributor above the share counts at the value before",
    { max_share: "0.5" },
    {
      from: { a: "100", b: "35", c: "30" },
      previous: released("90", { a: "30", b: "30", c: "30" }),
    },
    { value: "95", counted: { a: "30", b: "35", c: "30" }, heldOut: { a: "max_share" } },
  ),
  onReleaseDay(
    "max_share: checked again after each contributor is held out",
    { max_share: "0.4" },
    {
      from: { a: "100", b: "50", c: "30" },
      previous: released("80", { a: "20", b: "30", c: "30" }),
    },
    { value: "80", counted: { a: "20", b: "30", c: "30" }, heldOut: both("a", "b", "max_share") },
  ),
  onReleaseDay(
    "max_share: an unchanged contributor may stay above the share",
    { max_share: "0.3" },
    { from: { a: "90", b: "10" }, previous: released("95", { a: "90", b: "5" }) },
    { value: "100", counted: { a: "90", b: "10" } },
  ),
  onReleaseDay(
    "max_share: a first release can hold out every contributor and publish 0",
    { max_share: "0.3" },
    { from: { a: "100", b: "40", c: "30", d: "30" } },
    {
      value: "0",
      counted: { a: "0", b: "0", c: "0", d: "0" },
      heldOut: { a: "max_share", b: "max_share", c: "max_share", d: "max_share" },
    },
  ),
  onReleaseDay(
    "max_share: with no large_change_holdout there is no exemption, a public contributor included",
    { max_share: "0.5" },
    { from: { a: ["100", "public"], b: "40" }, previous: released("80", { a: "40", b: "40" }) },
    { value: "80", counted: { a: "40", b: "40" }, heldOut: { a: "max_share" } },
  ),
  onReleaseDay(
    "max_share: uses the exemptions of large_change_holdout",
    { max_share: "0.5", large_change_holdout: holdout("1000", ["public"]) },
    { from: { a: ["100", "public"], b: "40" }, previous: released("80", { a: "40", b: "40" }) },
    { value: "140", counted: { a: "100", b: "40" } },
  ),

  /* Counted values */
  onReleaseDay(
    "no part that needs contributors: the ones given are not counted",
    { round_down: "100" },
    { from: { a: "300", b: "45" }, previous: released("200", { a: "200" }) },
    { value: "300" },
  ),
  onReleaseDay(
    "large_change_holdout: after a release that kept no counted values, every contributor starts from 0",
    { large_change_holdout: holdout("50") },
    { from: { a: "300", b: "45" }, previous: released("345") },
    { value: "45", counted: { a: "0", b: "45" }, heldOut: { a: "large_change_holdout" } },
  ),

  /* min_contributors */
  onReleaseDay(
    "min_contributors: too few changes keep the published and counted values, with a new value_as_of",
    { min_contributors: "2" },
    { from: { a: "50", b: "40" }, previous: released("80", { a: "40", b: "40" }) },
    { value: "80", counted: { a: "40", b: "40" } },
  ),
  onReleaseDay(
    "min_contributors: changes from N contributors release the total",
    { min_contributors: "2" },
    { from: { a: "50", b: "45" }, previous: released("80", { a: "40", b: "40" }) },
    { value: "95", counted: { a: "50", b: "45" } },
  ),
  onReleaseDay(
    "min_contributors: a contributor held out is not a change",
    { min_contributors: "2", large_change_holdout: holdout("50") },
    { from: { a: "500", b: "45" }, previous: released("80", { a: "40", b: "40" }) },
    { value: "80", counted: { a: "40", b: "40" } },
  ),
  noRelease(
    "min_contributors: too few contributors for a first release: absent",
    { min_contributors: "2" },
    { trueValue: "50", from: { a: "50" }, previous: null, next: null },
  ),

  /* Together */
  onReleaseDay(
    "every part: hold out, sum, round_down, then never_decrease",
    {
      round_down: "100",
      never_decrease: true,
      large_change_holdout: holdout("500"),
      max_share: "0.9",
      min_contributors: "2",
    },
    {
      from: { a: "2000", b: "420", c: "350" },
      previous: released("700", { a: "200", b: "300", c: "210" }),
    },
    {
      value: "900",
      counted: { a: "200", b: "420", c: "350" },
      heldOut: { a: "large_change_holdout" },
    },
  ),
];

function both(a: string, b: string, rule: string): Record<string, string> {
  return { [a]: rule, [b]: rule };
}

const METRIC: Omit<MethodologyMetric, "rule"> = {
  key: "example.com/widgets_in_stock",
  kind: "point",
  unit: "count",
  profile: "equity/0.1",
  source_key: "example.widgets",
  source_params: {},
  description: "The point of the rule vectors.",
  dimensions: {},
  trust: "declared",
  aggregation: "publisher",
  tags: [],
};

/** A case as the reference engine's input. */
function engineInput(c: RuleCase): RuleInput {
  const p = c.previous;
  return {
    metric: { ...METRIC, rule: c.rule },
    frozen: c.rule.freeze,
    date: c.date,
    value:
      c.true_value === null
        ? null
        : {
            metric_key: METRIC.key,
            cutoff: `${c.date}T00:00:00Z`,
            value: c.true_value,
            ...(c.contributors ? { contributions: c.contributors } : {}),
            input_hashes: [],
          },
    thresholdByValue: c.threshold_by_value,
    previous: p && {
      metric_key: METRIC.key,
      date: p.value_as_of,
      published_value: p.value,
      value_as_of: p.value_as_of,
      released_at: p.released_at,
      ...(p.counted ? { counted: p.counted.map((x) => ({ ...x, disclosure: null })) } : {}),
    },
    releasedAt: RELEASED_AT,
  };
}

/** What the reference engine decides for a case, in the vector's form. */
export function engineResult(c: RuleCase): Expected {
  const { decision, release } = decideMetric(engineInput(c));
  return {
    action: release ? decision.action : "absent",
    value: decision.published_value,
    value_as_of: release?.value_as_of ?? null,
    released_at: release?.released_at ?? null,
    next_release_not_before: release?.next_release_not_before ?? null,
    counted:
      decision.counted?.map(({ contributor_id, value }) => ({ contributor_id, value })) ?? null,
    held_out: decision.held_out ?? [],
  };
}

/** The vectors, after checking each against the reference rule engine. */
export function ruleVectors(): unknown {
  for (const c of cases) {
    if (c.previous && c.previous.value_as_of >= c.date)
      throw new Error(`${c.name}: the previous release is not of an earlier snapshot`);
    const got = engineResult(c);
    if (canonicalize(got) !== canonicalize(c.expected))
      throw new Error(
        `${c.name}: the engine decides ${canonicalize(got)}, the vector states ${canonicalize(c.expected)}`,
      );
  }
  return {
    description:
      "How a point's rule parts apply on one snapshot (SPEC 4.5). Inputs: the snapshot `date`, the methodology entry's `rule`, the `true_value` for the value date (null when none was computed), each contributor's value and disclosure (`contributors`, null when the source gives none), the true value of the holdout's `threshold_by` metric in the same snapshot (`threshold_by_value`, null when unknown), the series' `previous` release (null before its first) with each contributor's counted value, and `released_at`, the time of this decision. `expected`: `action` is release, hold or absent (never released, so the series is not in the snapshot); `value`, `value_as_of`, `released_at` and `next_release_not_before` are the item's; `counted` is each contributor's counted value after it, by contributor_id; `held_out` is each contributor this release held out and by which part. The contributor values are restricted data on a real feed (SPEC 10); these are made up.",
    released_at: RELEASED_AT,
    cases,
  };
}
