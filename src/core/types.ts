/**
 * Wire types of CADF 0.x documents (SPEC.md). Property names are the JSON
 * member names. No member is a JSON number: quantities are decimal strings.
 */
import type { SignatureAlgorithm } from "./algorithms.js";
import type { PathStep } from "./merkle.js";

/** The specification version this library writes. */
export const SPEC_VERSION = "0.6";

/**
 * Whether this library reads documents of `version`: its own and every later one with the same
 * number before the dot, which only adds to it (SPEC.md section 13).
 */
export function readsSpecVersion(version: string): boolean {
  const [major, minor] = SPEC_VERSION.split(".").map(Number);
  const m = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(version);
  // 0.5 is the first version this holds for.
  return m !== null && Number(m[1]) === major && Number(m[2]) >= Math.min(minor ?? 0, 5);
}

/** Whether `version` (`major.minor`, the same major) is later than this package's. */
export function isLaterSpecVersion(version: string): boolean {
  return Number(version.split(".")[1]) > Number(SPEC_VERSION.split(".")[1]);
}

/** What `readsSpecVersion` accepts, in words. */
export const READS_VERSIONS = "0.5 and the later versions of the same major";

/** A decimal string: optional minus, digits, optional fraction. No exponent, no plus sign, no `-0`. */
export const DECIMAL_RE = /^(?:0|-?(?:0\.[0-9]*[1-9]|[1-9][0-9]*(?:\.[0-9]*[1-9])?))$/;
/** A non-negative integer as a decimal string. */
export const UINT_RE = /^(0|[1-9][0-9]*)$/;
/** `YYYY-MM-DD`. */
export const DATE_RE = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
/** RFC 3339 UTC timestamp, whole seconds or fractional, `Z` suffix. */
export const TIMESTAMP_RE =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z$/;
/** A UTC instant in whole seconds, no fraction: one instant has one text, and string order is time order. */
export const INSTANT_RE =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]Z$/;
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
/** Dimension names. A dimension's value is any non-empty text. */
export const DIMENSION_TOKEN_RE = /^[a-z0-9][a-z0-9_.-]*$/;
/**
 * What a metric measures (SPEC.md section 3.3). A `point` is a level at an
 * instant and is never added. A `flow` is an amount over the item's
 * period `[period_start, period_end)` and is additive over distinct periods.
 */
export type MetricKind = "point" | "flow";

export type Aggregation = "publisher" | "asset" | "record";
export type PublicationMode = "root" | "full";
/** `mainnet`, `testnet`, `devnet`, `localnet`, or the name of another Canton network. */
export type Network = string;

export interface Asset {
  /** `cip0056-instrument`, `isin`, `cusip`, `registry-scoped`, or any other scheme (SPEC.md 3.4). */
  id_scheme: string;
  id: string;
  /** The instrument admin party; required for `cip0056-instrument`, whose `id` is the instrument's id. */
  admin?: string;
  asset_class?: string;
  name?: string;
  symbol?: string;
}

/** Extension members: DNS-prefixed keys with text values (SPEC.md 3.7). */
export type Meta = Record<string, string>;

/** When the value was true, and when it was released (SPEC.md 4.1). */
export interface Release {
  /** A point: the instant the value describes. A flow: its `period_end`. */
  value_as_of: string;
  /** When the publisher released this value. */
  released_at: string;
  /** Informative: the publisher expects no newer value before this instant. */
  next_release_not_before?: string;
}

export interface Privacy {
  /** What the value adds up. */
  aggregation?: Aggregation;
  /** What was held back, in the publisher's words, for example `round_down-1000`. */
  suppression?: string;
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
  /** Absent from the hashed form; present on every served, anchored item. */
  anchor?: Anchor;
}

export interface Source {
  provider: string;
  license: string;
}

export interface ItemSignature {
  key_id: string;
  alg: SignatureAlgorithm;
  /** Standard padded base64 of the raw signature: 64 bytes for `ed25519`, 3309 for `ml-dsa-65`. */
  sig: string;
}

export interface CadfItem {
  item_id: string;
  feed_id: string;
  /** The profile whose vocabulary and rules the item follows, `<name>/<version>`. */
  profile?: string;
  asset: Asset;
  metric: string;
  /** Absent on a withdrawal, and only there: see `withdrawn`. */
  value?: string;
  /** On a correction that takes back the value it replaces and gives none (SPEC.md section 8). */
  withdrawn?: true;
  unit: string;
  as_of: string;
  /** Flows only: the start of the period the value covers, included. */
  period_start?: string;
  /** Flows only: the end of the period the value covers, excluded. */
  period_end?: string;
  dimensions: Record<string, string>;
  release: Release;
  privacy?: Privacy;
  evidence: Evidence;
  source?: Source;
  meta?: Meta;
  replaces?: string;
  signature?: ItemSignature;
}

/** An item that states a value: every one but a withdrawal. */
export type ValueItem = CadfItem & { value: string };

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

export interface FeedDocument {
  spec_version: string;
  feed_id: string;
  publisher: PublisherInfo;
  network: Network;
  generated_at: string;
  /** Cursor to poll with `?since=`; always present. */
  next: string;
  has_more: boolean;
  items: CadfItem[];
}

export interface SigningKey {
  key_id: string;
  alg: SignatureAlgorithm;
  /** Standard padded base64 of the raw public key: 32 bytes for `ed25519`, 1952 for `ml-dsa-65`. */
  public_key: string;
  status: "active" | "retired";
  valid_from: string;
  valid_until: string | null;
}

export interface DiscoveryFeed {
  feed_id: string;
  title: string;
  /** Who can read the feed; `public` when absent (SPEC.md 9.1). */
  access?: "public" | "restricted";
  /** When the publisher publishes, in words. */
  update_policy?: string;
  /** The publisher expects no longer gap between snapshots, for example `P1D`. Absent when it promises none. */
  max_interval?: string;
  profiles?: string[];
  feed_url: string;
  atom_url?: string;
  /** The archive's URL with `{as_of}` in place of the snapshot's instant. */
  archive_url_template: string;
  /** The feed's log document. */
  log_url: string;
  methodology_url: string;
  mode: PublicationMode;
  /** The feed this one continues, with the size and root of its log when it ended. */
  replaces?: FeedReference;
  /** The feed that continues this one, which has ended. */
  replaced_by?: FeedReference;
  meta?: Meta;
}

/** Another feed (SPEC.md 9.1): under the same base URL, or at `discovery_url`. */
export interface FeedReference {
  feed_id: string;
  discovery_url?: string;
  log_size?: string;
  log_root?: string;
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
   * the create. Absent when the feed does not serve it.
   */
  template_id?: string;
  /**
   * The synchronizer the create was committed on, as the ledger reported it.
   * With `created_event_blob`, what a party that is not an observer needs to
   * disclose the declaration (VERIFY, "Check a declaration on Canton").
   * Absent when the feed does not serve it.
   */
  synchronizer_id?: string;
  supersedes: string | null;
  /** Position of the declaration's entry in the feed's log. */
  log_index: string;
  /** The declaration's `history` as created. */
  history: DeclarationHistory;
}

export interface ArchiveSnapshot {
  revision: string;
  as_of: string;
  methodology_url: string;
  methodology_sha256: string;
  signing_key_id: string;
  declaration: ArchiveDeclaration;
  /** Inclusion of this snapshot's entry in the head's log. The log document says the same. */
  log_proof?: LogProof;
  /**
   * Consistency proof from the log of `history.previous` to this declaration's
   * log; `null` only for the feed's first declaration (`log_index` 0).
   */
  consistency_proof: string[] | null;
  items: CadfItem[];
}

export interface ArchiveDocument {
  spec_version: string;
  feed_id: string;
  as_of: string;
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
