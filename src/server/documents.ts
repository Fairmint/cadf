/**
 * Builds the public documents (SPEC.md section 9) from published snapshots.
 * Nothing here computes a metric: every item is served exactly as the
 * publisher stored it after signing, and every other member is configuration
 * or a stored declaration reference.
 *
 * Documents are written as canonical JSON (RFC 8785), so the same state
 * always gives the same bytes and the same `ETag`.
 */
import { canonicalize } from "../core/canonical-json.js";
import {
  type ArchiveDocument,
  type ArchiveSnapshot,
  type CadfItem,
  type DiscoveryDocument,
  type FeedDocument,
  type HistoryMode,
  type Network,
  type PublicationMode,
  type SigningKey,
  SPEC_VERSION,
} from "../core/types.js";
import {
  DECLARATION_PACKAGE_NAME,
  DECLARATION_RELEASES,
  DECLARATION_TEMPLATE,
} from "../internal/protocol.js";
import { addDays, snapshotAsOf } from "../rules/dates.js";

import type { feedUrls } from "./config.js";
import { type logMembersFinder, servedBlob } from "./log.js";
import type { PublishedItem, PublishedSnapshot } from "./reader.js";

export { DECLARATION_PACKAGE_NAME, DECLARATION_TEMPLATE };

/** The newest `cadf-declaration` release (0.4.0): discovery's default `declaration_template.package_id`. */
export const DECLARATION_PACKAGE_ID = (
  DECLARATION_RELEASES[DECLARATION_RELEASES.length - 1] as { packageId: string }
).packageId;

/** `generated_at` of a feed with nothing published yet (a fixed value keeps its `ETag` stable). */
export const EMPTY_FEED_GENERATED_AT = "1970-01-01T00:00:00Z";

export interface PublisherIdentity {
  partyId: string;
  displayName: string;
  cnsName: string | null;
}

type Urls = ReturnType<typeof feedUrls>;

export function toJsonText(doc: unknown): string {
  return canonicalize(doc);
}

export function buildFeedPage(args: {
  feedId: string;
  publisher: PublisherIdentity;
  signingKeyId: string;
  network: Network;
  generatedAt: string;
  next: string;
  hasMore: boolean;
  items: PublishedItem[];
}): FeedDocument {
  return {
    spec_version: SPEC_VERSION,
    feed_id: args.feedId,
    publisher: {
      party_id: args.publisher.partyId,
      display_name: args.publisher.displayName,
      ...(args.publisher.cnsName ? { cns_name: args.publisher.cnsName } : {}),
      signing_key_id: args.signingKeyId,
    },
    network: args.network,
    generated_at: args.generatedAt,
    next: args.next,
    has_more: args.hasMore,
    supersessions: args.items
      .filter((i) => i.replaces !== null)
      .map((i) => ({ item_id: i.replaces ?? "", replaced_by: i.item.item_id })),
    items: args.items.map((i) => i.item),
  };
}

export function buildArchive(
  feedId: string,
  date: string,
  snapshots: PublishedSnapshot[],
  fallbackMethodologyUrl: string,
  options: {
    disclosureReference?: boolean;
    /** The feed's log, when it keeps one: each snapshot it holds gets its log members. */
    logMembers?: ReturnType<typeof logMembersFinder>;
  } = {},
): ArchiveDocument {
  return {
    spec_version: SPEC_VERSION,
    feed_id: feedId,
    date,
    snapshots: snapshots.map((s): ArchiveSnapshot => {
      const log = options.logMembers?.(s) ?? null;
      return {
        revision: String(s.revision),
        as_of: snapshotAsOf(date),
        methodology_url: s.items[0]?.evidence.methodology ?? fallbackMethodologyUrl,
        methodology_sha256: s.methodologySha256,
        signing_key_id: s.signingKeyId,
        declaration: {
          contract_id: s.contractId,
          update_id: s.updateId,
          record_time: s.recordTime,
          mode: s.mode,
          merkle_root: s.merkleRoot,
          tree_size: String(s.treeSize),
          created_event_blob: servedBlob(s.mode, s.createdEventBlob, s.items),
          // With the blob, what a party that is not an observer needs to disclose the declaration.
          // Opt-in: readers on `@fairmint/cadf` 0.6.0 or earlier refuse an archive that carries them.
          ...(options.disclosureReference === true
            ? {
                ...(s.templateId ? { template_id: s.templateId } : {}),
                ...(s.synchronizerId ? { synchronizer_id: s.synchronizerId } : {}),
              }
            : {}),
          supersedes: s.supersedes,
          ...(log ? { log_index: log.log_index, history: log.history } : {}),
        },
        ...(log ? { log_proof: log.log_proof, consistency_proof: log.consistency_proof } : {}),
        padding_leaves: s.paddingLeafHashes,
        items: s.items,
      };
    }),
  };
}

/** One feed of a discovery document. */
export interface DiscoveryFeedInput {
  feedId: string;
  title: string;
  profiles: string[];
  urls: Urls;
  methodologyUrl: string;
  mode: PublicationMode;
  history: HistoryMode;
}

/** The discovery document of a base URL: the publisher, and every feed it serves there. */
export function buildDiscovery(args: {
  publisher: PublisherIdentity;
  network: Network;
  feeds: readonly DiscoveryFeedInput[];
  signingKeys: SigningKey[];
  observers: string[];
  declarationPackageId: string;
}): DiscoveryDocument {
  return {
    spec_version: SPEC_VERSION,
    publisher: {
      party_id: args.publisher.partyId,
      display_name: args.publisher.displayName,
      ...(args.publisher.cnsName ? { cns_name: args.publisher.cnsName } : {}),
    },
    network: args.network,
    feeds: args.feeds.map((f) => ({
      feed_id: f.feedId,
      title: f.title,
      profiles: f.profiles,
      feed_url: f.urls.feed,
      atom_url: f.urls.atom,
      archive_url_template: f.urls.archiveTemplate,
      methodology_url: f.methodologyUrl,
      mode: f.mode,
      anchored: true,
      history: f.history,
      ...(f.history === "log" ? { log_url: f.urls.log } : {}),
    })),
    signing_keys: args.signingKeys,
    observer_parties: args.observers,
    declaration_template: {
      package_name: DECLARATION_PACKAGE_NAME,
      template: DECLARATION_TEMPLATE,
      package_id: args.declarationPackageId,
    },
  };
}

function xml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function entryTitle(item: CadfItem): string {
  return `${item.metric}: ${item.value} ${item.unit}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `9 Dec 2026` from `2026-12-09`. */
function dayText(date: string): string {
  const [y, m, d] = date.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1] ?? m} ${y}`;
}

/**
 * A flow period in words: `9 Dec 2026 (UTC)` for one day, `1 Oct – 31 Dec
 * 2026 (UTC)` for several. The end is the last day covered, `period_end`
 * minus one day.
 */
function periodText(periodStart: string, periodEnd: string): string {
  const first = periodStart.slice(0, 10);
  const last = addDays(periodEnd.slice(0, 10), -1);
  if (first === last) return `${dayText(first)} (UTC)`;
  const from =
    first.slice(0, 4) === last.slice(0, 4) ? dayText(first).slice(0, -5) : dayText(first);
  return `${from} – ${dayText(last)} (UTC)`;
}

/**
 * A flow states its period only (SPEC 9.3): without the methodology the
 * server cannot tell a hold from a lagged release. A point says when its
 * value was taken if that is not the snapshot date.
 */
function entrySummary(item: CadfItem): string {
  const rules = ` Rules: ${item.privacy.suppression}.`;
  if (item.period_start !== undefined && item.period_end !== undefined) {
    return `${item.metric} = ${item.value} ${item.unit} for ${periodText(item.period_start, item.period_end)}.${rules}`;
  }
  const held =
    item.release.value_as_of === item.as_of.slice(0, 10)
      ? ""
      : ` Value as of ${item.release.value_as_of}, released ${item.release.released_at}.`;
  return `${item.metric} = ${item.value} ${item.unit} as of ${item.as_of}.${held}${rules}`;
}

/**
 * Atom 1.0 rendering of a feed page (SPEC.md 9.3). Verification uses the
 * embedded JSON item, never the text.
 */
export function buildAtom(page: FeedDocument, urls: Urls): string {
  const p = page.publisher;
  const entries = page.items.map((item) => {
    return [
      "  <entry>",
      `    <id>${xml(item.item_id)}</id>`,
      `    <title>${xml(entryTitle(item))}</title>`,
      `    <updated>${xml(item.as_of)}</updated>`,
      `    <summary>${xml(entrySummary(item))}</summary>`,
      `    <category term="${xml(item.asset.asset_class)}"/>`,
      `    <category term="${xml(item.metric)}"/>`,
      `    <link rel="alternate" href="${xml(item.evidence.methodology)}"/>`,
      `    <content type="application/json">${xml(canonicalize(item))}</content>`,
      "  </entry>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${xml(p.party_id)}</id>`,
    `  <title>${xml(`${p.display_name}: ${page.feed_id}`)}</title>`,
    `  <updated>${xml(page.generated_at)}</updated>`,
    `  <author><name>${xml(p.display_name)}</name>${p.cns_name ? `<uri>${xml(p.cns_name)}</uri>` : ""}</author>`,
    `  <link rel="self" type="application/atom+xml" href="${xml(urls.atom)}"/>`,
    `  <link rel="alternate" type="application/json" href="${xml(urls.feed)}"/>`,
    `  <link rel="describedby" type="application/json" href="${xml(urls.discovery)}"/>`,
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}
