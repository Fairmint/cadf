/**
 * Release some series once a month. CADF 0.3 has the schedules `daily` and
 * `quarter_start` only. A host that calls `runJob` itself gets a monthly
 * release from a `daily` series that is frozen on every day but a month's
 * last: the held days repeat the month-end number with its `value_as_of`,
 * and a flow's next period covers the whole month. docs/publishing.md,
 * "Release cadences", shows this function; test/monthly.test.ts runs it.
 */
import { type Methodology, methodologyHash } from "@fairmint/cadf/publisher";
import { effectiveMethodology, type JobDeps } from "@fairmint/cadf/runtime";

export function monthly(
  methodology: Methodology,
  series: readonly string[],
): Pick<JobDeps, "methodology" | "effectiveMethodology" | "methodologyFor"> {
  const held = effectiveMethodology(
    methodology,
    series.map((target) => ({
      feedId: methodology.feed_id,
      kind: "series",
      target,
      frozen: true,
      version: 1,
      reason: "released once a month",
      changedBy: "schedule",
      createdAt: "",
    })),
  );
  return {
    methodology,
    effectiveMethodology: async (asOf) => {
      // A day's cutoff is the midnight that ends it, so a month's last day ends on the 1st.
      const releases = asOf.getUTCDate() === 1;
      // A correction asks with the time it was requested, which is no midnight.
      const isCutoff = asOf.getTime() % 86_400_000 === 0;
      return releases || !isCutoff ? methodology : held;
    },
    methodologyFor: async (sha256) =>
      [methodology, held].find((m) => methodologyHash(m) === sha256) ?? null,
  };
}
