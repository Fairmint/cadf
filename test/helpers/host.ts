/**
 * A test feed (`createTestFeed`) behind a host that misbehaves: a test
 * answers a path itself, changes what a path serves, or acts between two
 * requests. Also the ledger behind the feed, read as route A reads it.
 */
import type { ArchiveDocument, LogDocument } from "../../src/core/types.js";
import type { TestFeed } from "../../src/testing/index.js";
import type { DeclarationFetcher, DeclarationLookup } from "../../src/validate/ledger.js";
import { KNOWN_DECLARATION_PACKAGES } from "../../src/validate/packages.js";

export interface Host {
  readonly baseUrl: string;
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Every request, as path and query. */
  readonly log: string[];
  /** Answers a request instead of the feed; undefined to let the feed answer. */
  answer: (path: string) => Response | undefined | Promise<Response | undefined>;
  /** Changes a JSON document the feed served, in place. */
  edit: (path: string, doc: Record<string, unknown>) => void;
}

export function hostOf(feed: TestFeed): Host {
  const host: Host = {
    baseUrl: feed.baseUrl,
    log: [],
    answer: () => undefined,
    edit: () => {},
    async fetch(url, init) {
      const u = new URL(url);
      const path = `${u.pathname}${u.search}`;
      host.log.push(path);
      const answered = await host.answer(path);
      if (answered) return answered;
      const res = await feed.fetch(url, init);
      const text = await res.text();
      if (res.status !== 200 || !text.startsWith("{"))
        return new Response(res.status === 304 ? null : text, {
          status: res.status,
          headers: res.headers,
        });
      const doc = JSON.parse(text) as Record<string, unknown>;
      host.edit(path, doc);
      return new Response(JSON.stringify(doc), { status: 200, headers: res.headers });
    },
  };
  return host;
}

/** `edit` for a host that leaves the items of `hidden` out of its feed pages. */
export function hideItems(hidden: (itemId: string) => boolean): Host["edit"] {
  return (path, doc) => {
    if (!path.includes("/feed.json")) return;
    const page = doc as {
      items: { item_id: string }[];
      supersessions: { item_id: string; replaced_by: string }[];
    };
    page.items = page.items.filter((i) => !hidden(i.item_id));
    page.supersessions = page.supersessions.filter((x) => !hidden(x.replaced_by));
  };
}

export async function logOf(feed: TestFeed): Promise<LogDocument> {
  const res = await feed.fetch(`${feed.baseUrl}/${feed.feedId}/log`);
  return (await res.json()) as LogDocument;
}

async function headSnapshot(feed: TestFeed, log: LogDocument) {
  const own = log.entries.at(-1);
  const date = own?.as_of.slice(0, 10);
  const res = await feed.fetch(`${feed.baseUrl}/${feed.feedId}/archive/${date}`);
  const { snapshots } = (await res.json()) as ArchiveDocument;
  return snapshots.find((s) => s.declaration.contract_id === own?.contract_id);
}

/** The feed's ledger: its head is active, everything else archived. `asked` lists the lookups. */
export function ledgerOf(feed: TestFeed): DeclarationFetcher & { asked: string[] } {
  const asked: string[] = [];
  const released = KNOWN_DECLARATION_PACKAGES.at(-1);
  const templateId = `${released?.package_id}:${released?.template}`;
  return {
    asked,
    readsArchived: true,
    async fetchDeclaration(contractId): Promise<DeclarationLookup> {
      asked.push(contractId);
      const log = await logOf(feed);
      const { head } = log;
      if (contractId !== head.contract_id)
        return log.entries.some((e) => e.contract_id === contractId)
          ? { status: "archived", template_id: templateId }
          : { status: "not_found" };
      const snapshot = await headSnapshot(feed, log);
      return {
        status: "active",
        template_id: templateId,
        declaration: {
          publisher: log.publisher.party_id,
          observers: [],
          feedId: log.feed_id,
          asOf: snapshot?.as_of ?? "",
          specVersion: "0.3",
          profiles: ["equity/0.1"],
          methodologyHash: snapshot?.methodology_sha256 ?? "",
          mode: "Root",
          merkleRoot: head.merkle_root,
          items: [],
          signingKeyId: snapshot?.signing_key_id ?? "",
          revision: snapshot?.revision ?? "1",
          supersedes: snapshot?.declaration.supersedes ?? null,
          history: head.history,
        },
      };
    },
  };
}
