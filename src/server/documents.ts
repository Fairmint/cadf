/**
 * Builds the public documents (SPEC.md section 9) from published snapshots.
 * Nothing here computes a metric: items are served exactly as the publisher
 * stored them after signing. Documents are canonical JSON (RFC 8785), so the
 * same state always gives the same bytes and the same `ETag`.
 */
import { canonicalize } from "../core/canonical-json.js";
import {
  type ArchiveDocument,
  type ArchiveSnapshot,
  type CadfItem,
  type DiscoveryDocument,
  type FeedDocument,
  type Network,
  type SigningKey,
  SPEC_VERSION,
} from "../core/types.js";
import {
  DECLARATION_PACKAGE_NAME,
  DECLARATION_TEMPLATE,
  FEED_DECLARATION_PACKAGE_ID,
} from "../internal/protocol.js";
import type { feedUrls, ServingConfig } from "./config.js";
import type { logMembersFinder } from "./log.js";
import type { PublishedItem, PublishedSnapshot } from "./reader.js";

export { DECLARATION_PACKAGE_NAME, DECLARATION_TEMPLATE };

/** The `cadf-declaration` release a feed uses: discovery's default `declaration_template.package_id`. */
export const DECLARATION_PACKAGE_ID: string = FEED_DECLARATION_PACKAGE_ID;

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
    items: args.items.map((i) => i.item),
  };
}

export function buildArchive(
  feedId: string,
  asOf: string,
  snapshots: PublishedSnapshot[],
  fallbackMethodologyUrl: string,
  options: {
    disclosureReference?: boolean;
    /** The log members of each snapshot, from the feed's log (`logMembersFinder`). */
    logMembers: ReturnType<typeof logMembersFinder>;
  },
): ArchiveDocument {
  return {
    spec_version: SPEC_VERSION,
    feed_id: feedId,
    as_of: asOf,
    snapshots: snapshots.map((s): ArchiveSnapshot => {
      const log = options.logMembers(s);
      return {
        revision: String(s.revision),
        as_of: asOf,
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
          created_event_blob: s.createdEventBlob,
          // Opt-in: with the blob, what a party that is not an observer needs to disclose the
          // declaration.
          ...(options.disclosureReference === true
            ? {
                ...(s.templateId ? { template_id: s.templateId } : {}),
                ...(s.synchronizerId ? { synchronizer_id: s.synchronizerId } : {}),
              }
            : {}),
          supersedes: s.supersedes,
          log_index: log.log_index,
          history: log.history,
        },
        log_proof: log.log_proof,
        consistency_proof: log.consistency_proof,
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
  config: Pick<
    ServingConfig,
    "mode" | "access" | "updatePolicy" | "maxInterval" | "replaces" | "replacedBy" | "meta"
  >;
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
      ...(f.config.access ? { access: f.config.access } : {}),
      ...(f.config.updatePolicy ? { update_policy: f.config.updatePolicy } : {}),
      ...(f.config.maxInterval ? { max_interval: f.config.maxInterval } : {}),
      ...(f.profiles.length > 0 ? { profiles: f.profiles } : {}),
      feed_url: f.urls.feed,
      atom_url: f.urls.atom,
      archive_url_template: f.urls.archiveTemplate,
      methodology_url: f.methodologyUrl,
      mode: f.config.mode,
      log_url: f.urls.log,
      ...(f.config.replaces ? { replaces: f.config.replaces } : {}),
      ...(f.config.replacedBy ? { replaced_by: f.config.replacedBy } : {}),
      ...(f.config.meta ? { meta: f.config.meta } : {}),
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
  return `${item.metric}: ${item.withdrawn ? "withdrawn" : `${item.value} ${item.unit}`}`;
}

/** `2026-12-09`, or `2026-12-09 06:00` when the instant is not a midnight. All times are UTC. */
function instantText(instant: string): string {
  const [day, time] = instant.replace("Z", "").split("T");
  return time === "00:00:00" ? `${day}` : `${day} ${time?.replace(/:00$/, "")}`;
}

/** A flow says its period, a point when its value was taken (SPEC.md 9.3). */
function entrySummary(item: CadfItem): string {
  const { metric, value, unit, period_start: from, period_end: to } = item;
  const when =
    from !== undefined && to !== undefined
      ? `from ${instantText(from)} to ${instantText(to)} UTC, end excluded`
      : `as of ${instantText(item.release.value_as_of)} UTC`;
  const rules = item.privacy?.suppression ? ` Rules: ${item.privacy.suppression}.` : "";
  if (item.withdrawn) return `${metric}: the value ${when} is withdrawn.`;
  return `${metric} = ${value} ${unit} ${when}.${rules}`;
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
      ...(item.asset.asset_class ? [`    <category term="${xml(item.asset.asset_class)}"/>`] : []),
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
