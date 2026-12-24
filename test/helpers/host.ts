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

/**
 * From now on the feed publishes under a new version of its methodology, as
 * any change of it makes: `serve` answers for both, and `down` lists the
 * versions a request for which gets 503.
 */
export function newMethodology(feed: TestFeed): {
  readonly down: Set<"old" | "new">;
  readonly serve: (path: string) => Response | undefined;
} {
  const { name } = feed.methodology;
  const old = JSON.stringify(feed.methodology);
  Object.assign(feed.methodology, { name: name.replace(/\d+$/, (n) => String(Number(n) + 1)) });
  const documents = { old, new: JSON.stringify(feed.methodology) };
  const down = new Set<"old" | "new">();
  return {
    down,
    serve: (path) => {
      if (!path.includes("/methodology/")) return undefined;
      const version = path.endsWith(`/${name}`) ? "old" : "new";
      return down.has(version)
        ? new Response("", { status: 503 })
        : new Response(documents[version], { headers: { "content-type": "application/json" } });
    },
  };
}

export async function logOf(feed: TestFeed): Promise<LogDocument> {
  const res = await feed.fetch(`${feed.baseUrl}/${feed.feedId}/log`);
  return (await res.json()) as LogDocument;
}

async function headSnapshot(feed: TestFeed, log: LogDocument) {
  const own = log.entries.at(-1);
  const asOf = own?.as_of;
  const res = await feed.fetch(`${feed.baseUrl}/${feed.feedId}/archive/${asOf}`);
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
        signatories: [log.publisher.party_id],
        declaration: {
          publisher: log.publisher.party_id,
          observers: [],
          feedId: log.feed_id,
          asOf: snapshot?.as_of ?? "",
          specVersion: "0.4",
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
