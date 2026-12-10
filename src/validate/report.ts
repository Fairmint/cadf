/**
 * Findings of `cadf validate`. Every check has a stable id; failures and
 * warnings are listed one by one, passes are counted.
 */
import type { RecordedHead } from "./log.js";

export const CHECKS = [
  "discovery",
  "keys",
  "methodology",
  "feed.schema",
  "feed.paging",
  "feed.etag",
  "feed.atom",
  "item.schema",
  "item.id",
  "item.signature",
  "item.anchor",
  "item.methodology",
  "item.period",
  "item.release",
  "item.profile",
  "item.log",
  "correction",
  "series",
  "archive",
  "declaration",
  "log",
  "ledger",
] as const;

export type CheckId = (typeof CHECKS)[number];
export type FindingStatus = "pass" | "fail" | "warn" | "skip";

export interface Finding {
  status: FindingStatus;
  check: CheckId;
  /** What was checked: a URL, an item id, a contract id. */
  subject: string;
  message: string;
}

/**
 * Whether a snapshot is anchored on Canton: `anchored` (its declaration, or the
 * head's history log that commits it, was confirmed), `not_anchored` (the check
 * found it archived without a log entry, or not matching), or `unchecked`
 * (no ledger check ran, or it could not tell).
 */
export type AnchorStatus = "anchored" | "not_anchored" | "unchecked";

/** One snapshot's result of the on-ledger check. */
export interface SnapshotAnchor {
  feed_id: string;
  /** The archive date the snapshot was served under (YYYY-MM-DD). */
  date: string;
  revision: string;
  /** The snapshot's own declaration. */
  contract_id: string;
  anchored: AnchorStatus;
  /** What confirmed it (`declaration`: the active declaration; `log`: the head's history log). */
  via?: "declaration" | "log";
  /** Why, in one line. */
  detail: string;
}

export type CheckCounts = Record<FindingStatus, number>;

export interface ValidationReport {
  target: string;
  /** True when no check failed. Warnings and skips do not fail a feed. */
  ok: boolean;
  /** Every failure, warning and skip; passes only with `verbose`. */
  findings: Finding[];
  counts: Record<CheckId, CheckCounts>;
  /** Every snapshot checked, in feed, date and revision order, with its on-ledger result. */
  snapshots: SnapshotAnchor[];
  stats: {
    pages: number;
    items: number;
    snapshots: number;
    declarations: number;
    archive_dates: number;
  };
  /**
   * Every head recorded so far: `ValidateOptions.recordedHeads` plus the
   * head of each feed that passed VERIFY "Check the log" step 4 this run (its
   * log, ledger and fork checks, the ledger and prefix check of each
   * declaration looked up, every archive and snapshot checked, and the
   * binding of every copy of an item the feed served whose own checks
   * passed). An archive that cannot be read withholds it when it was asked
   * for (`dates`) or the log has an entry of its date. Failures in other
   * feeds and items failing only their own checks do not withhold it. Pass it back as
   * `recordedHeads` on the next run (`cadf validate --state` does).
   */
  heads: RecordedHead[];
}

export class Reporter {
  readonly findings: Finding[] = [];
  readonly counts = Object.fromEntries(
    CHECKS.map((c) => [c, { pass: 0, fail: 0, warn: 0, skip: 0 }]),
  ) as Record<CheckId, CheckCounts>;

  constructor(private readonly verbose = false) {}

  private add(status: FindingStatus, check: CheckId, subject: string, message: string): void {
    this.counts[check][status]++;
    if (status !== "pass" || this.verbose) this.findings.push({ status, check, subject, message });
  }

  pass(check: CheckId, subject: string, message = "ok"): void {
    this.add("pass", check, subject, message);
  }
  fail(check: CheckId, subject: string, message: string): void {
    this.add("fail", check, subject, message);
  }
  warn(check: CheckId, subject: string, message: string): void {
    this.add("warn", check, subject, message);
  }
  skip(check: CheckId, subject: string, message: string): void {
    this.add("skip", check, subject, message);
  }

  /** Records a pass when `errors` is empty, else one failure per error. Returns true on pass. */
  expect(
    check: CheckId,
    subject: string,
    errors: readonly string[],
    passMessage?: string,
  ): boolean {
    if (errors.length === 0) {
      this.pass(check, subject, passMessage);
      return true;
    }
    for (const e of errors) this.fail(check, subject, e);
    return false;
  }

  /** Failures reported so far, to tell whether a block of checks failed. */
  get failures(): number {
    return CHECKS.reduce((n, c) => n + this.counts[c].fail, 0);
  }

  get failed(): boolean {
    return CHECKS.some((c) => this.counts[c].fail > 0);
  }
}

const ANCHOR_LABEL: Record<AnchorStatus, string> = {
  anchored: "ANCHORED",
  not_anchored: "NOT ANCHORED",
  unchecked: "COULDN'T CHECK",
};

/** Plain-text rendering for a terminal: problems first, then a table of counts. */
export function formatReport(report: ValidationReport): string {
  const lines: string[] = [`cadf validate ${report.target}`, ""];
  const order: FindingStatus[] = ["fail", "warn", "skip", "pass"];
  for (const status of order) {
    for (const f of report.findings.filter((x) => x.status === status)) {
      lines.push(
        `${status.toUpperCase().padEnd(4)}  ${f.check.padEnd(16)} ${f.subject}: ${f.message}`,
      );
    }
  }
  if (report.findings.length > 0) lines.push("");
  lines.push(
    `${"check".padEnd(18)}${"pass".padStart(7)}${"fail".padStart(7)}${"warn".padStart(7)}${"skip".padStart(7)}`,
  );
  for (const c of CHECKS) {
    const n = report.counts[c];
    if (n.pass + n.fail + n.warn + n.skip === 0) continue;
    lines.push(
      `${c.padEnd(18)}${String(n.pass).padStart(7)}${String(n.fail).padStart(7)}${String(n.warn).padStart(7)}${String(n.skip).padStart(7)}`,
    );
  }
  if (report.snapshots.length > 0) {
    lines.push("", "snapshots on Canton");
    for (const a of report.snapshots) {
      lines.push(
        `${ANCHOR_LABEL[a.anchored].padEnd(18)}${a.feed_id} ${a.date} r${a.revision}: ${a.detail}`,
      );
    }
  }
  const s = report.stats;
  lines.push(
    "",
    `${s.pages} feed page(s), ${s.items} item(s), ${s.snapshots} snapshot(s), ${s.declarations} declaration(s), ${s.archive_dates} archive date(s)`,
    report.ok ? "RESULT: PASS" : "RESULT: FAIL",
  );
  return lines.join("\n");
}
