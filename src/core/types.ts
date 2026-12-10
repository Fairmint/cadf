/**
 * Wire types of CADF 0.x documents (SPEC.md). Property names are the JSON
 * member names. No member is a JSON number: quantities are decimal strings.
 */
import type { PathStep } from "./merkle.js";

export const SPEC_VERSION = "0.3";

/** A decimal string: optional minus, digits, optional fraction. No exponent, no plus sign. */
export const DECIMAL_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/;
/** A non-negative integer as a decimal string. */
export const UINT_RE = /^(0|[1-9][0-9]*)$/;
/** `YYYY-MM-DD`. */
export const DATE_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
/** RFC 3339 UTC timestamp, whole seconds or fractional, `Z` suffix. */
export const TIMESTAMP_RE =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z$/;
/** Feed ids: lowercase, no colon (the item id separator). */
export const FEED_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/**
 * Profile names: one DNS-style label (lowercase letters, digits and inner
 * hyphens, at most 63 characters). A profile name never contains a dot, so
 * it can never be mistaken for an extension namespace.
 */
export const PROFILE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/**
 * Extension namespaces: a DNS name of at least two labels (each 1 to 63
 * characters, lowercase letters, digits and inner hyphens), the last
 * starting with a letter. For example `example.com`.
 */
export const EXTENSION_NAMESPACE_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/**
 * Metric keys: `<profile>/<name>` for a profile key, or `<dns-name>/<name>`
 * for an extension key (SPEC.md section 3.2). The name is lowercase letters,
 * digits and underscores.
 */
export const METRIC_KEY_RE =
  /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/[a-z0-9][a-z0-9_]*$/;

/** The part of a metric key before the slash: a profile name or an extension namespace. */
export function metricNamespace(key: string): string {
  const slash = key.indexOf("/");
  return slash < 0 ? "" : key.slice(0, slash);
}

/** True for a well-formed DNS-prefixed extension key such as `example.com/cap_tables_count`. */
export function isExtensionKey(key: string): boolean {
  return METRIC_KEY_RE.test(key) && EXTENSION_NAMESPACE_RE.test(metricNamespace(key));
}
/** Dimension keys and values. */
export const DIMENSION_TOKEN_RE = /^[a-z0-9][a-z0-9_.-]*$/;
/** Suppression rule list: `name[-param]` joined by `; `. */
export const SUPPRESSION_RE = /^[a-z][a-z_]*(-[0-9.]+)?(; [a-z][a-z_]*(-[0-9.]+)?)*$/;

/**
 * What a metric measures (SPEC.md section 3.3). A `point` is a level at the
 * snapshot cutoff and is never added. A `flow` is an amount over the item's
 * period `[period_start, period_end)` and is additive over distinct periods.
 */
export type MetricKind = "point" | "flow";

/** A flow period boundary: UTC midnight, `YYYY-MM-DDT00:00:00Z` (SPEC.md section 3.3). */
export const PERIOD_BOUNDARY_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T00:00:00Z$/;

export type Trust = "declared" | "recomputed" | "proven";
export type Visibility = "public" | "restricted";
export type Aggregation = "publisher" | "asset" | "record";
export type PublicationMode = "root" | "full";
export type Network = "mainnet" | "devnet" | "testnet" | "localnet";
export type HistoryMode = "log" | "keep-active";

export interface Asset {
  id_scheme: "cip0056-instrument" | "registry-scoped" | "isin" | "cusip";
  id: string;
  asset_class: string;
  name?: string;
  symbol?: string;
}

/** When the value last changed hands from the rule engine (SPEC.md, "Release"). */
export interface Release {
  /** Rule schedule name, for example `daily` or `quarter_start`. */
  schedule: string;
  /** Date whose data the value was taken from. */
  value_as_of: string;
  /** When the publisher released this value. */
  released_at: string;
  /** Earliest date a different value may appear, or null when unknown (a frozen metric). */
  next_release_not_before: string | null;
}

export interface Privacy {
  visibility: Visibility;
  aggregation: Aggregation;
  /** The rule parts applied, for example `quarter_start; round_down-100000000`. */
  suppression: string;
}

export interface Anchor {
  contract_id: string;
  update_id: string;
  record_time: string;
  mode: PublicationMode;
  merkle_root: string;
  tree_size: string;
  leaf_index: string;
  leaf_salt: string;
  inclusion_path: PathStep[];
}

export interface Evidence {
  methodology: string;
  methodology_sha256: string;
  record_time?: string;
  migration_id?: string;
  update_id?: string;
  package_ids?: string[];
  /** Absent from the hashed form; present on every served, anchored item. */
  anchor?: Anchor;
}

export interface Source {
  provider: string;
  license: string;
}

export interface ItemSignature {
  key_id: string;
  alg: "ed25519";
  /** Standard padded base64 of the 64-byte Ed25519 signature. */
  sig: string;
}

export interface CadfItem {
  item_id: string;
  feed_id: string;
  profile: string;
  asset: Asset;
  metric: string;
  value: string;
  unit: string;
  as_of: string;
  /** Flows only: the start of the period the value covers, included (UTC midnight). */
  period_start?: string;
  /** Flows only: the end of the period the value covers, excluded (UTC midnight). */
  period_end?: string;
  dimensions: Record<string, string>;
  trust: Trust;
  release: Release;
  privacy: Privacy;
  evidence: Evidence;
  source?: Source;
  replaces?: string;
  signature?: ItemSignature;
}

/** An item as committed: no `evidence.anchor`, no `signature`. */
export type HashedItem = Omit<CadfItem, "signature" | "evidence"> & {
  evidence: Omit<Evidence, "anchor">;
};

export interface PublisherInfo {
  party_id: string;
  display_name: string;
  cns_name?: string;
  signing_key_id: string;
}

export interface Supersession {
  item_id: string;
  replaced_by: string;
}

export interface FeedDocument {
  spec_version: string;
  feed_id: string;
  publisher: PublisherInfo;
  network: Network;
  generated_at: string;
  /** Cursor to poll with `?since=`; always present. */
  next: string;
  has_more: boolean;
  supersessions: Supersession[];
  items: CadfItem[];
}

export interface SigningKey {
  key_id: string;
  alg: "ed25519";
  /** Standard padded base64 of the 32-byte raw Ed25519 public key. */
  public_key: string;
  status: "active" | "retired";
  valid_from: string;
  valid_until: string | null;
}

export interface DiscoveryFeed {
  feed_id: string;
  title: string;
  profiles: string[];
  feed_url: string;
  atom_url: string;
  archive_url_template: string;
  methodology_url: string;
  mode: PublicationMode;
  anchored: boolean;
  /** `log` when the feed keeps a history log (SPEC.md section 6, History). */
  history: HistoryMode;
  /** The feed's log document. Present exactly when `history` is `log`. */
  log_url?: string;
}

export interface DiscoveryDocument {
  spec_version: string;
  publisher: Omit<PublisherInfo, "signing_key_id">;
  network: Network;
  feeds: DiscoveryFeed[];
  signing_keys: SigningKey[];
  observer_parties: string[];
  declaration_template: {
    package_name: string;
    template: string;
    package_id: string | null;
  };
}

export interface ArchiveDeclaration {
  contract_id: string;
  update_id: string;
  record_time: string;
  mode: PublicationMode;
  merkle_root: string;
  tree_size: string;
  created_event_blob: string | null;
  /**
   * The declaration's template id in package-id form
   * (`<package id>:Cadf.Declaration:CadfDeclaration`), as the ledger reported
   * the create. Absent for a snapshot anchored before it was recorded.
   */
  template_id?: string;
  /**
   * The synchronizer the create was committed on, as the ledger reported it.
   * With `created_event_blob`, what a party that is not an observer needs to
   * disclose the declaration (VERIFY, "Check a declaration on Canton").
   * Absent for a snapshot anchored before it was recorded.
   */
  synchronizer_id?: string;
  supersedes: string | null;
  /** Position of the declaration's entry in the feed's log. Feeds with a log only. */
  log_index?: string;
  /** The declaration's `history` as created; `null` for one created without it. Feeds with a log only. */
  history?: DeclarationHistory | null;
}

export interface ArchiveSnapshot {
  revision: string;
  as_of: string;
  methodology_url: string;
  methodology_sha256: string;
  signing_key_id: string;
  declaration: ArchiveDeclaration;
  /** Inclusion of this snapshot's entry in the head's log. Feeds with a log only. */
  log_proof?: LogProof;
  /**
   * Consistency proof from the log of `history.previous` to this declaration's
   * log; `null` when there is no such earlier log. Feeds with a log only.
   */
  consistency_proof?: string[] | null;
  /** Leaf hashes of padding leaves, in leaf order after the items. */
  padding_leaves: string[];
  items: CadfItem[];
}

export interface ArchiveDocument {
  spec_version: string;
  feed_id: string;
  date: string;
  snapshots: ArchiveSnapshot[];
}

/** A declaration's `history` (SPEC.md 5.7): its log's size and root, its own entry last. */
export interface DeclarationHistory {
  size: string;
  root: string;
  /** The declaration it was created from; `null` for a feed's first declaration. */
  previous: string | null;
}

export interface LogProof {
  head_size: string;
  head_root: string;
  inclusion_path: PathStep[];
}

/** The active declaration a log document is served for (SPEC.md 9.5). */
export interface LogHead {
  contract_id: string;
  update_id: string;
  record_time: string;
  mode: PublicationMode;
  merkle_root: string;
  history: DeclarationHistory;
  created_event_blob: string | null;
  template_id?: string;
  synchronizer_id?: string;
  observers?: string[];
}

export interface LogDocumentEntry {
  log_index: string;
  as_of: string;
  revision: string;
  merkle_root: string;
  /** The declaration that anchored the entry's snapshot. */
  contract_id: string;
  /**
   * The declarations that replaced it through observer changes, oldest
   * first (SPEC.md 6); absent when none did.
   */
  observer_changes?: string[];
  /** Whether the entry's newest declaration (the last observer change, else `contract_id`) is active. */
  active: boolean;
}

export interface LogDocument {
  spec_version: string;
  feed_id: string;
  publisher: Omit<PublisherInfo, "signing_key_id">;
  network: Network;
  generated_at: string;
  head: LogHead;
  /** One page of entries, oldest first (SPEC.md 9.5). */
  entries: LogDocumentEntry[];
  /** The `start` of the next page, present when more entries follow. */
  next_start?: string;
}

/** `/<feed_id>/log/consistency?from=<m>` (SPEC.md 9.5): the log of size `from` is a prefix of the head's. */
export interface LogConsistencyDocument {
  from: string;
  /** The head's log size. */
  to: string;
  head_root: string;
  /** RFC 9162 consistency proof from size `from` to size `to` (SPEC.md 5.7). */
  proof: string[];
}
