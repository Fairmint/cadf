/**
 * Writing verified items to a flat file or a warehouse load: the row and
 * line formats the reference sinks use, and the `ItemSink` they implement.
 * Pass a sink `newlyEffective` (or `items()`) after a sync, never raw feed
 * items: only the consumer's verified, effective items are written.
 *
 * The formats are pure functions, so they run in a browser too. Appending
 * to files is in `@fairmint/cadf/sinks` (Node.js).
 */
import { canonicalize } from "../core/canonical-json.js";
import type { CadfItem } from "../core/types.js";
import { parseRevision } from "../validate/checks.js";

/** Where verified items go. */
export interface ItemSink {
  /**
   * Delivers items and returns how many were new. An item the sink already
   * holds (the same `item_id`) is skipped, so delivering again after a
   * resumed or repeated sync is safe.
   */
  write(items: readonly CadfItem[]): Promise<number>;
}

interface Column {
  readonly name: string;
  /** The cell text; an absent or null member is an empty cell. */
  readonly of: (item: CadfItem) => string | null | undefined;
}

const COLUMNS: readonly Column[] = [
  { name: "item_id", of: (i) => i.item_id },
  { name: "feed_id", of: (i) => i.feed_id },
  { name: "profile", of: (i) => i.profile },
  { name: "asset_id_scheme", of: (i) => i.asset.id_scheme },
  { name: "asset_id", of: (i) => i.asset.id },
  { name: "asset_class", of: (i) => i.asset.asset_class },
  { name: "asset_name", of: (i) => i.asset.name },
  { name: "asset_symbol", of: (i) => i.asset.symbol },
  { name: "metric", of: (i) => i.metric },
  { name: "value", of: (i) => i.value },
  { name: "unit", of: (i) => i.unit },
  { name: "as_of", of: (i) => i.as_of },
  // 1 for an item as first published, 2 and up for a correction (SPEC.md 3.1).
  { name: "revision", of: (i) => String(parseRevision(i.item_id)?.revision ?? 1) },
  { name: "period_start", of: (i) => i.period_start },
  { name: "period_end", of: (i) => i.period_end },
  { name: "dimensions", of: (i) => canonicalize(i.dimensions) },
  { name: "trust", of: (i) => i.trust },
  { name: "release_schedule", of: (i) => i.release.schedule },
  { name: "value_as_of", of: (i) => i.release.value_as_of },
  { name: "released_at", of: (i) => i.release.released_at },
  { name: "next_release_not_before", of: (i) => i.release.next_release_not_before },
  { name: "privacy_visibility", of: (i) => i.privacy.visibility },
  { name: "privacy_aggregation", of: (i) => i.privacy.aggregation },
  { name: "privacy_suppression", of: (i) => i.privacy.suppression },
  { name: "methodology", of: (i) => i.evidence.methodology },
  { name: "methodology_sha256", of: (i) => i.evidence.methodology_sha256 },
  { name: "anchor_record_time", of: (i) => i.evidence.anchor?.record_time },
  { name: "anchor_contract_id", of: (i) => i.evidence.anchor?.contract_id },
  { name: "anchor_merkle_root", of: (i) => i.evidence.anchor?.merkle_root },
  { name: "source_provider", of: (i) => i.source?.provider },
  { name: "source_license", of: (i) => i.source?.license },
  { name: "replaces", of: (i) => i.replaces },
  { name: "signature_key_id", of: (i) => i.signature?.key_id },
];

/** The CSV columns, in file order. Changing them is a breaking change for a file already written. */
export const ITEM_CSV_COLUMNS: readonly string[] = COLUMNS.map((c) => c.name);

/** RFC 4180 record terminator. */
const EOL = "\r\n";

/** A field quoted when it holds a comma, a quote or a line break, with quotes doubled. */
function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The CSV header record, with its line break. */
export function itemCsvHeader(): string {
  return `${ITEM_CSV_COLUMNS.map(csvField).join(",")}${EOL}`;
}

/**
 * One item as a CSV record, with its line break. Every cell is the item's text
 * as is (a decimal `value` stays exact; `dimensions` is canonical JSON); an
 * absent or null member is an empty cell.
 */
export function itemCsvRow(item: CadfItem): string {
  return `${COLUMNS.map((c) => csvField(c.of(item) ?? "")).join(",")}${EOL}`;
}

/**
 * One item as a JSONL line, with its line break: the item's canonical JSON
 * (RFC 8785), so equal items are equal lines and a line is the item as served.
 */
export function itemJsonlLine(item: CadfItem): string {
  return `${canonicalize(item)}\n`;
}
