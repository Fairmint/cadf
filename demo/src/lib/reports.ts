/**
 * The Reports view's model: the held items grouped by snapshot date
 * (`as_of`), then by the declaration that anchors them (one per revision),
 * with what the archive check said about each snapshot.
 */
import type { ArchiveVerification, CadfItem } from "@fairmint/cadf/consumer";
import { dateOf } from "./format";
import type { ItemRecord } from "./session";

export interface SnapshotView {
  readonly key: string;
  readonly asOf: string;
  readonly contractId: string | null;
  readonly updateId: string | null;
  readonly recordTime: string | null;
  readonly merkleRoot: string | null;
  readonly treeSize: string | null;
  readonly mode: string | null;
  /** From the archive; null when the archive did not list the declaration. */
  readonly revision: string | null;
  readonly supersedes: string | null;
  /** The archive's check of this snapshot; null when it was not checked. */
  readonly archiveOk: boolean | null;
  readonly archiveProblems: readonly string[];
  readonly items: readonly (ItemRecord & { readonly item: CadfItem })[];
}

export interface DateGroup {
  readonly date: string;
  readonly archiveUrl: string | null;
  readonly snapshots: readonly SnapshotView[];
}

export interface ReportModel {
  readonly dates: readonly DateGroup[];
  /** Copies that failed the served-item schema: they cannot be placed in a snapshot. */
  readonly unreadable: readonly ItemRecord[];
}

function revisionNumber(s: SnapshotView): number {
  return s.revision === null ? Number.MAX_SAFE_INTEGER : Number(s.revision);
}

export function buildReport(
  records: readonly ItemRecord[],
  archives: ReadonlyMap<string, ArchiveVerification>,
): ReportModel {
  const unreadable: ItemRecord[] = [];
  const byDate = new Map<
    string,
    Map<string, SnapshotView & { items: SnapshotView["items"][number][] }>
  >();
  for (const record of records) {
    const item = record.verification.item;
    if (!item) {
      unreadable.push(record);
      continue;
    }
    const date = dateOf(item.as_of);
    const anchor = item.evidence.anchor;
    const key = anchor?.contract_id ?? `unanchored:${item.as_of}`;
    let snapshots = byDate.get(date);
    if (!snapshots) {
      snapshots = new Map();
      byDate.set(date, snapshots);
    }
    let snapshot = snapshots.get(key);
    if (!snapshot) {
      const archive = archives.get(date);
      const archived = archive?.archive?.snapshots.find(
        (s) => anchor !== undefined && s.declaration.contract_id === anchor.contract_id,
      );
      const checked = archive?.snapshots.find(
        (s) => anchor !== undefined && s.contract_id === anchor.contract_id,
      );
      snapshot = {
        key,
        asOf: item.as_of,
        contractId: anchor?.contract_id ?? null,
        updateId: anchor?.update_id ?? null,
        recordTime: anchor?.record_time ?? null,
        merkleRoot: anchor?.merkle_root ?? null,
        treeSize: anchor?.tree_size ?? null,
        mode: anchor?.mode ?? null,
        revision: archived?.revision ?? null,
        supersedes: archived?.declaration.supersedes ?? null,
        // A problem with the archive document itself (unreadable, wrong feed_id
        // or date) fails every snapshot of the date, whatever its own root says.
        archiveOk: archive ? archive.problems.length === 0 && checked?.ok === true : null,
        archiveProblems: archive
          ? [
              ...archive.problems,
              ...(checked
                ? checked.problems
                : archive.archive === null
                  ? ["the archive was not read, so this declaration could not be checked"]
                  : ["the archive does not list this declaration"]),
            ]
          : [],
        items: [],
      };
      snapshots.set(key, snapshot);
    }
    snapshot.items.push({ ...record, item });
  }
  const dates = [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([date, snapshots]) => ({
      date,
      archiveUrl: archives.get(date)?.url ?? null,
      snapshots: [...snapshots.values()].sort((a, b) => revisionNumber(a) - revisionNumber(b)),
    }));
  return { dates, unreadable };
}

/** Snapshots whose archive check failed (the document, its root or its items). */
export function failedSnapshots(report: ReportModel): number {
  return report.dates.reduce(
    (n, d) => n + d.snapshots.filter((s) => s.archiveOk === false).length,
    0,
  );
}
