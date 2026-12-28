/**
 * The operator commands of `cadf serve`: `cadf correct`, `cadf freeze`,
 * `cadf unfreeze` and `cadf requests`. None of them publishes or decides
 * anything. The first three check a request and leave it in the state
 * directory, where the running service takes it up at its next sweep; the
 * last shows what became of them.
 */
import type { Env } from "../cli-env.js";
import { errorText } from "../internal/util.js";
import type { Methodology, SnapshotState, Store } from "../publisher/types.js";
import { findSeries, seriesKey } from "../rules/engine.js";
import { type CorrectionRequest, checkCorrectionRequest } from "../runtime/corrections.js";
import {
  checkFreezeTarget,
  type FreezeRecord,
  type FreezeTarget,
  freezeStatus,
} from "../runtime/freeze.js";
import { SERVICE_ENV } from "../service/config.js";
import { FileStore } from "../service/file-adapters.js";
import { readCorrections } from "../service/file-corrections.js";
import { FileFreezeStore } from "../service/file-freezes.js";
import { toSnake } from "../service/json-file.js";
import {
  dropRequest,
  type NewOperatorRequest,
  type OperatorRequest,
  type RefusedRequest,
  refusedRequests,
  type UnreadableRequest,
  unreadableRequests,
  waitingRequests,
} from "../service/requests.js";
import {
  readFeedDirs,
  readServiceFile,
  type ServiceFile,
  stateFiles,
} from "../service/state-dir.js";
import { type CliOutput, type Command, OutputError, UsageError } from "./command.js";
import { instantOf, parseOptions } from "./options.js";

const STATE_OPTION = { "state-dir": { type: "string" }, feed: { type: "string" } } as const;
const PERSON_OPTIONS = { reason: { type: "string" }, author: { type: "string" } } as const;

const STATE_HELP = `  --state-dir <dir>  the service's state directory (default: ${SERVICE_ENV.stateDir}, else ./cadf-state)
  --feed <feed_id>   the feed; required when the service publishes several`;
const PERSON_HELP = `  --reason <text>    why; kept in the state directory, never published (required)
  --author <who>     who asks, for example an email address; kept with it (required)
${STATE_HELP}`;
const FILED_HELP = `It writes one request file and changes nothing else: the running service takes it up at its next
sweep. Run it where the state directory is (in the container, or on the machine with the volume).

Exit codes:
  0  the request is filed
  1  refused, with why; nothing was filed
  2  not called as above, or the directory is not a service's or cannot be read or written`;

interface Service extends ServiceFile {
  stateDir: string;
}

/** The directory of the feed that `--feed` names: `root`, or where the service said that feed is. */
function feedDirOf(root: string, feedId: string | undefined): string {
  const dirs = readFeedDirs(root);
  if (dirs === null) return root;
  const known = [...dirs.keys()].join(", ");
  if (feedId === undefined && dirs.size > 1)
    throw new UsageError(`the service publishes several feeds: name one with --feed (${known})`);
  const dir = feedId === undefined ? [...dirs.values()][0] : dirs.get(feedId);
  if (dir === undefined)
    throw new UsageError(`the service publishes no feed ${feedId}; it publishes ${known}`);
  return dir;
}

function serviceOf(
  values: { "state-dir"?: string | undefined; feed?: string | undefined },
  env: Env,
): Service {
  const root =
    values["state-dir"] ?? (env[SERVICE_ENV.stateDir]?.trim() || undefined) ?? "./cadf-state";
  let service: Service;
  try {
    const stateDir = feedDirOf(root, values.feed);
    service = { stateDir, ...readServiceFile(stateDir) };
  } catch (e) {
    throw new UsageError(errorText(e));
  }
  const { feed_id } = service.methodology;
  if (values.feed !== undefined && values.feed !== feed_id)
    throw new UsageError(`the service publishes no feed ${values.feed}; it publishes ${feed_id}`);
  return service;
}

/** What `read` finds in the state directory; a file it cannot read is the caller's to put right. */
async function inState<T>({ stateDir }: Service, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    throw new UsageError(`the state in ${stateDir} could not be read: ${errorText(e)}`);
  }
}

function personOf(values: { reason?: string | undefined; author?: string | undefined }) {
  const { reason, author } = values;
  if (reason === undefined || author === undefined)
    throw new UsageError("--reason <text> and --author <who> are required");
  return { reason: reason.trim(), author: author.trim() };
}

function refuse(out: CliOutput, problems: readonly string[]): number {
  for (const problem of problems) out.stderr(`refused: ${problem}\n`);
  return 1;
}

async function file(service: Service, request: NewOperatorRequest, out: CliOutput) {
  const { stateDir } = service;
  const { id } = await dropRequest(stateDir, request).catch((e: unknown) => {
    throw new OutputError(
      `the request was not filed: ${stateDir} could not be written: ${errorText(e)}`,
    );
  });
  out.stdout(
    `filed ${id}; the service takes it up at its next sweep (one every ${service.sweepMinutes} min). cadf requests shows what became of it\n`,
  );
  return 0;
}

/* ------------------------------------------------------------------ */
/* cadf correct                                                        */
/* ------------------------------------------------------------------ */

/** Every revision of the snapshot at `asOf`, oldest first. */
async function revisionsOf(store: Store, feedId: string, asOf: string): Promise<SnapshotState[]> {
  const out: SnapshotState[] = [];
  for (let revision = 1; ; revision++) {
    const state = await store.loadSnapshot({ feed_id: feedId, as_of: asOf, revision });
    if (!state) return out;
    out.push(state);
  }
}

/** Why the service could not correct the snapshot at `asOf` now; empty when it can. */
async function correctionProblems(
  { stateDir, methodology, fileStore }: Service,
  asOf: string,
): Promise<string[]> {
  const open = readCorrections(stateFiles(stateDir).corrections).find(
    (r) => r.asOf === asOf && (r.status === "pending" || r.status === "running"),
  );
  if (open) return [`request ${open.id} for ${asOf} is ${open.status}; wait until it is done`];
  const waiting = waitingRequests(stateDir).find((r) => r.kind === "correct" && r.asOf === asOf);
  if (waiting) return [`request ${waiting.id} for ${asOf} still waits for the service`];
  // The host keeps its snapshots elsewhere: the service itself checks them.
  if (!fileStore) return [];
  const revisions = await revisionsOf(new FileStore(stateDir), methodology.feed_id, asOf);
  if (!revisions[0]?.publish) return [`there is no published snapshot of ${asOf}`];
  return [];
}

const correct: Command = {
  name: "correct",
  summary: "ask the running service to publish a correction of one snapshot",
  help: `usage: cadf correct <as_of> --series <key> [--series <key>]... [--withdraw] --reason <text> --author <who>

Asks for a correction of the snapshot with this as_of (YYYY-MM-DDTHH:MM:SSZ; a date alone
is its midnight UTC): the service computes the named series again
from the sources, passes them through the same release rules, and publishes them as a new
revision that replaces the old items. It also releases what came too late for the snapshot: a
metric it held or left out. Put the source right first. The value is never given here.

With --withdraw it publishes that the values are taken back and gives none: for a value that is
wrong with no right one to put in its place. Readers then use the release before it. Later
snapshots do not give the value again; another correction, without --withdraw, does.

  --series <key>     a series to correct (required; repeatable): a metric key, or key:name=value
                     with its dimensions; when two assets share those, the full series key
  --withdraw         take the values back instead of computing them again
${PERSON_HELP}

${FILED_HELP}

Example:
  cadf correct 2027-01-05T00:00:00Z --series example.com/stock --reason "late scanner upload" --author ops@example.com`,
  async run(argv, env, out) {
    const { values, positionals } = parseOptions(argv, {
      ...STATE_OPTION,
      ...PERSON_OPTIONS,
      series: { type: "string", multiple: true },
      withdraw: { type: "boolean" },
    });
    const [given, ...rest] = positionals;
    if (given === undefined || rest.length > 0)
      throw new UsageError("cadf correct takes the as_of of one snapshot");
    const asOf = instantOf("as_of", given);
    if (!values.series) throw new UsageError("--series <key> is required");
    const { reason, author } = personOf(values);
    const service = serviceOf(values, env);
    if (!service.takesCorrections)
      return refuse(out, ["this service's host keeps its own correction requests; file it there"]);
    const feedId = service.methodology.feed_id;
    let series: string[];
    try {
      ({ series } = checkCorrectionRequest(service.methodology, {
        feedId,
        asOf,
        series: values.series,
        reason,
        requestedBy: author,
      }));
    } catch (e) {
      const known = service.methodology.metrics.map(seriesKey).join(", ");
      return refuse(out, [`${errorText(e)}; the methodology's series: ${known}`]);
    }
    const problems = await inState(service, () => correctionProblems(service, asOf));
    if (problems.length > 0) return refuse(out, problems);
    const withdraw = values.withdraw === true;
    return file(service, { kind: "correct", feedId, asOf, series, withdraw, reason, author }, out);
  },
};

/* ------------------------------------------------------------------ */
/* cadf freeze, cadf unfreeze                                          */
/* ------------------------------------------------------------------ */

function targetOf(
  name: string,
  positionals: readonly string[],
  tag: string | undefined,
): FreezeTarget {
  const [series, ...rest] = positionals;
  if ((series === undefined) === (tag === undefined) || rest.length > 0)
    throw new UsageError(`cadf ${name} takes one series, or --tag <tag>`);
  return tag !== undefined
    ? { kind: "tag", target: tag }
    : { kind: "series", target: series as string };
}

function currentFreezes({ stateDir, methodology }: Service): Promise<FreezeRecord[]> {
  return new FileFreezeStore(stateFiles(stateDir).freezes).load(methodology.feed_id);
}

async function freezeProblems(
  service: Service,
  kind: "freeze" | "unfreeze",
  target: FreezeTarget,
): Promise<string[]> {
  if (kind === "freeze") return checkFreezeTarget(service.methodology, target);
  const held = (await currentFreezes(service)).some(
    (f) => f.frozen && f.kind === target.kind && f.target === target.target,
  );
  const waits = waitingRequests(service.stateDir).some(
    (r) => r.kind === "freeze" && r.targetKind === target.kind && r.target === target.target,
  );
  if (held || waits) return [];
  return [
    `no operator freeze holds ${target.kind} ${target.target} (a freeze in the methodology file is lifted there)`,
  ];
}

function freezeCommand(kind: "freeze" | "unfreeze", text: { summary: string; about: string }) {
  return {
    name: kind,
    summary: text.summary,
    help: `usage: cadf ${kind} <series> --reason <text> --author <who>
       cadf ${kind} --tag <tag> --reason <text> --author <who>

${text.about}

  --tag <tag>        every series that carries this tag, instead of one series
${PERSON_HELP}

${FILED_HELP}

Example:
  cadf ${kind} example.com/stock --reason "scanner under repair" --author ops@example.com`,
    async run(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
      const { values, positionals } = parseOptions(argv, {
        ...STATE_OPTION,
        ...PERSON_OPTIONS,
        tag: { type: "string" },
      });
      const { kind: targetKind, target: named } = targetOf(kind, positionals, values.tag);
      const { reason, author } = personOf(values);
      const service = serviceOf(values, env);
      const { metrics } = service.methodology;
      const target = (targetKind === "series" && findSeries(metrics, named)) || named;
      if (!service.takesFreezes)
        return refuse(out, ["this service's host keeps its own freezes; change them there"]);
      const problems = await inState(service, () =>
        freezeProblems(service, kind, { kind: targetKind, target }),
      );
      if (problems.length > 0) return refuse(out, problems);
      const feedId = service.methodology.feed_id;
      return file(service, { kind, feedId, targetKind, target, reason, author }, out);
    },
  } satisfies Command;
}

const freeze = freezeCommand("freeze", {
  summary: "ask the running service to hold a series at its last released value",
  about: `Holds a series at its last released value from the next snapshot decided on, one that is stuck
included: a frozen series is not asked of its source. A flow is not released while it is frozen;
its next release covers the whole period since. The freeze is public: items name a methodology
version that states it.`,
});

const unfreeze = freezeCommand("unfreeze", {
  summary: "ask the running service to lift a freeze",
  about: `Lifts a freeze that cadf freeze made. A snapshot whose cutoff passed while the freeze was in force
stays held.`,
});

/* ------------------------------------------------------------------ */
/* cadf requests                                                       */
/* ------------------------------------------------------------------ */

interface Listing {
  waiting: OperatorRequest[];
  unreadable: UnreadableRequest[];
  refused: RefusedRequest[];
  corrections: CorrectionRequest[];
  freezes: { inForce: FreezeRecord[]; history: FreezeRecord[] };
}

async function listingOf({ stateDir, methodology }: Service): Promise<Listing> {
  const files = stateFiles(stateDir);
  const freezes = new FileFreezeStore(files.freezes);
  const feedId = methodology.feed_id;
  return {
    waiting: waitingRequests(stateDir),
    unreadable: unreadableRequests(stateDir),
    refused: refusedRequests(stateDir),
    corrections: readCorrections(files.corrections),
    freezes: {
      inForce: (await freezes.load(feedId)).filter((f) => f.frozen),
      history: await freezes.history(feedId),
    },
  };
}

function subjectOf(r: OperatorRequest | RefusedRequest): string {
  if (r.kind === undefined) return "not a request";
  if ("targetKind" in r) return `${r.kind} ${r.targetKind === "tag" ? "tag " : ""}${r.target}`;
  // In a refused file that a person wrote, any member can have any type.
  if (!("series" in r) || !Array.isArray(r.series)) return r.kind;
  return `${r.withdraw ? "withdraw" : "correct"} ${r.asOf} ${r.series.join(", ")}`;
}

function section(title: string, lines: readonly string[]): string {
  return `${title}${lines.length === 0 ? ": none" : `\n${lines.map((l) => `  ${l}`).join("\n")}`}\n`;
}

function correctionLine(r: CorrectionRequest): string {
  const outcome = `${r.status}${r.revision === null ? "" : `, revision ${r.revision}`}`;
  const why = r.error === null ? "" : `\n    refused: ${r.error}`;
  return `${r.id}  ${r.asOf} ${r.series.join(", ")}${r.withdraw ? " (withdraw)" : ""}  ${outcome}  (${r.requestedBy}: ${r.reason})${why}`;
}

function textOf(listing: Listing, methodology: Methodology): string {
  const { waiting, unreadable, refused, corrections, freezes } = listing;
  const holds = freezeStatus(methodology, freezes.inForce).filter((s) => s.frozenBy.length > 0);
  return [
    section(
      "Waiting for the next sweep",
      waiting.map((r) => `${r.id}  ${subjectOf(r)}  (${r.author}: ${r.reason})`),
    ),
    section(
      "Request files that cannot be read",
      unreadable.map((r) => `${r.id}  ${r.error}`),
    ),
    section(
      "Not taken up",
      refused.map((r) => `${r.id}  ${subjectOf(r)}\n    refused: ${r.error}`),
    ),
    section("Corrections", corrections.map(correctionLine)),
    section(
      "Operator freezes in force",
      freezes.inForce.map(
        (f) => `${f.kind} ${f.target}  since ${f.createdAt}  (${f.changedBy}: ${f.reason})`,
      ),
    ),
    section(
      "Series held",
      holds.map((s) => `${s.series}  by ${s.frozenBy.join(", ")}`),
    ),
  ].join("");
}

function jsonOf({ waiting, unreadable, refused, corrections, freezes }: Listing): string {
  const document = {
    waiting: waiting.map(toSnake),
    unreadable,
    refused: refused.map(toSnake),
    corrections: corrections.map(toSnake),
    freezes: {
      in_force: freezes.inForce.map(toSnake),
      history: freezes.history.map(toSnake),
    },
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

const requests: Command = {
  name: "requests",
  summary: "show the operator requests of a service, and what became of them",
  help: `usage: cadf requests [--state-dir <dir>] [--feed <feed_id>] [--json]

Shows the requests that wait for the service, the files among them that cannot be read, those it
did not take up and why, every correction with its status and revision, and the freezes in force.
Restricted: it prints people's reasons, and why a correction was refused can quote source data. To
withdraw a request that still waits, delete its file, requests/<id>.json in the feed's state directory.

${STATE_HELP}
  --json             one JSON document, with every freeze change ever made

Exit codes:
  0  printed
  2  not called as above, or the directory is not a service's or cannot be read`,
  async run(argv, env, out) {
    const { values, positionals } = parseOptions(argv, {
      ...STATE_OPTION,
      json: { type: "boolean" },
    });
    if (positionals.length > 0) throw new UsageError("cadf requests takes no arguments");
    const service = serviceOf(values, env);
    const listing = await inState(service, () => listingOf(service));
    out.stdout(values.json ? jsonOf(listing) : textOf(listing, service.methodology));
    return 0;
  },
};

/** The commands for whoever operates a `cadf serve`. */
export const operatorCommands: readonly Command[] = [correct, freeze, unfreeze, requests];
