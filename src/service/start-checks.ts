/** What the service checks before it publishes or serves anything: items cannot be changed later. */
import { errorText } from "../internal/util.js";
import { checkMethodologyProfiles } from "../publisher/methodology.js";
import type { Methodology } from "../publisher/types.js";
import { addDays } from "../rules/dates.js";
import type { AlertLog } from "../runtime/alerts.js";
import { type FreezeStore, unknownFreezeTargets } from "../runtime/freeze.js";
import { lastFullDay } from "../runtime/run.js";
import {
  bundledProfiles,
  type ProfileDefinition,
  parseProfile,
  profileRef,
} from "../validate/profiles.js";
import type { FileOps } from "./files.js";

/**
 * The bundled profiles and those in `files`. A file that repeats a bundled
 * profile's name and version is refused: readers would check against the other.
 */
export function profilesWith(
  ops: FileOps,
  files: readonly string[],
): Map<string, ProfileDefinition> {
  const profiles = bundledProfiles();
  for (const file of files) {
    const body = ops.read(file);
    if (body === null) throw new Error(`profile file ${file} does not exist`);
    let profile: ProfileDefinition;
    try {
      profile = parseProfile(new TextDecoder().decode(body));
    } catch (e) {
      throw new Error(`${file}: ${errorText(e)}`);
    }
    const ref = profileRef(profile);
    if (profiles.has(ref)) throw new Error(`${file}: profile ${ref} is already defined`);
    profiles.set(ref, profile);
  }
  return profiles;
}

/** Throws when an item of `methodology` could not validate; warns where that cannot be told. */
export function checkProfiles(
  methodology: Methodology,
  profiles: ReadonlyMap<string, ProfileDefinition>,
  log: AlertLog,
): void {
  const { errors, warnings } = checkMethodologyProfiles(methodology, profiles);
  if (errors.length > 0)
    throw new Error(
      `methodology ${methodology.name} breaks its profile's rules, so its items would fail validation: ${errors.join("; ")}`,
    );
  for (const warning of warnings) log.warn("cadf methodology not fully checked", { warning });
}

/** Tells the operator when the first and the next items will be seen, which is later than it looks. */
export function logTimes(
  config: { feedStart: string; settleSeconds: number; sweepMinutes: number },
  now: Date,
  log: AlertLog,
): void {
  const { feedStart, settleSeconds, sweepMinutes } = config;
  if (feedStart > lastFullDay(now))
    log.warn("cadf nothing to publish yet: a day is published once it is over", {
      feed_start: feedStart,
      first_publication: `${addDays(feedStart, 1)}T00:00:00Z`,
      sweep_minutes: sweepMinutes,
    });
  log.info("cadf feed pages list a snapshot some time after it is published", {
    settle_seconds: settleSeconds,
  });
}

export async function warnUnknownFreezes(
  methodology: Methodology,
  freezes: Pick<FreezeStore, "load">,
  log: AlertLog,
): Promise<void> {
  for (const f of unknownFreezeTargets(methodology, await freezes.load(methodology.feed_id)))
    log.warn("cadf operator freeze names nothing in the methodology", {
      kind: f.kind,
      target: f.target,
    });
}
