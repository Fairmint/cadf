/**
 * A fake publisher for the consumer tests, built from the spec's example
 * documents and the test vectors only (synthetic data, never a live feed):
 * the example discovery, methodology, archive and log, and a feed whose items a
 * test sets, paged by `pageSize` with `next` cursors, strong `ETag`s and
 * `304 Not Modified`. Every request is logged. A test can also fail a path,
 * hide the ETag or add unsigned supersessions. The demo's tests use it too.
 */
import { readFileSync } from "node:fs";
import type { FetchLike, FetchResponse, JsonObject } from "../../src/consumer/index.js";
import { sha256Hex, utf8 } from "../../src/core/bytes.js";
import { canonicalize, type JsonValue, parseStrictJson } from "../../src/core/canonical-json.js";
import { itemLeafHash, signItem } from "../../src/core/item.js";
import { consistencyProof, logLeafHash } from "../../src/core/log.js";
import { ed25519SeedSigner } from "../../src/core/signing.js";
import type { CadfItem, LogDocument } from "../../src/core/types.js";

export const BASE = "https://feed.example.com";

export function example(name: string): JsonObject {
  const text = readFileSync(new URL(`../../spec/examples/${name}`, import.meta.url), "utf8");
  return parseStrictJson(text) as JsonObject;
}

export function vector(name: string): JsonObject {
  const text = readFileSync(new URL(`../../vectors/${name}`, import.meta.url), "utf8");
  return parseStrictJson(text) as JsonObject;
}

/** A deep copy, so a test can change it freely. */
export function copy<T extends JsonValue>(value: T): T {
  return structuredClone(value);
}

/** The example feed page's items (five revision 1 items and one correction), in publication order. */
export function exampleItems(): JsonObject[] {
  return copy(example("feed.json").items as JsonObject[]);
}

/** Re-signs an item with the published test vector key (its seed ships in the vector, for tests). */
export async function resign(item: JsonObject): Promise<JsonObject> {
  const key = vector("snapshot.json").key as JsonObject;
  const seed = Uint8Array.from(
    (key.seed_hex as string).match(/../g)?.map((h) => Number.parseInt(h, 16)) ?? [],
  );
  const signer = ed25519SeedSigner(key.key_id as string, seed);
  return (await signItem(item as unknown as CadfItem, signer)) as unknown as JsonObject;
}

/**
 * A second item under `item`'s id with another value that passes every check
 * of its own (a one-leaf tree under the same declaration id, re-signed): what
 * a publisher that signs two items under one id serves. Only the archive
 * tells it from the real one.
 */
export async function equivocate(item: JsonObject, value: string): Promise<JsonObject> {
  const evidence = item.evidence as JsonObject;
  const anchor = evidence.anchor as JsonObject;
  const oneLeaf = { ...anchor, tree_size: "1", leaf_index: "0", inclusion_path: [] };
  const draft = { ...item, value, evidence: { ...evidence, anchor: oneLeaf } };
  const root = itemLeafHash(draft as unknown as CadfItem, anchor.leaf_salt as string);
  return resign({ ...draft, evidence: { ...evidence, anchor: { ...oneLeaf, merkle_root: root } } });
}

export interface FakePublisher {
  fetch: FetchLike;
  /** Requested URLs, with ` (If-None-Match)` appended to a conditional one. */
  log: string[];
  model: {
    discovery: JsonObject;
    methodology: JsonObject | string;
    archive: JsonObject;
    /** The feed's log document (`/example-equity/log`). */
    log: JsonObject;
    items: JsonObject[];
    pageSize: number;
    /** Served path to a raw body that replaces the route's own. */
    raw: Map<string, string>;
    /** Paths answered with a 500, as a transient server error is. */
    failPaths: Set<string>;
    /** When false, no response carries an ETag (what a browser sees when the server does not expose it). */
    exposeEtag: boolean;
    /** Unsigned supersessions added to the first page, beyond those the items' `replaces` imply. */
    extraSupersessions: { item_id: string; replaced_by: string }[];
  };
}

function response(status: number, body: string, headers: Record<string, string>): FetchResponse {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (n) => lower.get(n.toLowerCase()) ?? null },
    text: async () => body,
  };
}

function document(
  body: string,
  ifNoneMatch: string | undefined,
  exposeEtag: boolean,
): FetchResponse {
  const etag = `"${sha256Hex(utf8(body))}"`;
  if (ifNoneMatch === etag) return response(304, "", { etag });
  return response(200, body, {
    ...(exposeEtag ? { etag } : {}),
    "content-type": "application/json",
  });
}

/** The consistency document of `log` from `from` entries, as the reference server builds it. */
function consistencyOf(log: JsonObject, from: number): JsonObject {
  const doc = log as unknown as LogDocument;
  const leaves = doc.entries.map((e) =>
    logLeafHash({
      feedId: doc.feed_id,
      asOf: e.as_of,
      revision: e.revision,
      merkleRoot: e.merkle_root,
    }),
  );
  return {
    from: String(from),
    to: String(leaves.length),
    head_root: doc.head.history.root,
    proof: consistencyProof(leaves, from, leaves.length),
  };
}

export function fakePublisher(items: JsonObject[] = exampleItems()): FakePublisher {
  const model: FakePublisher["model"] = {
    discovery: example("discovery.json"),
    methodology: example("methodology.json"),
    archive: example("archive.json"),
    log: example("log.json"),
    items,
    pageSize: 2,
    raw: new Map(),
    failPaths: new Set(),
    exposeEtag: true,
    extraSupersessions: [],
  };
  const log: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const ifNoneMatch = init.headers["if-none-match"];
    log.push(`${u.pathname}${u.search}${ifNoneMatch ? " (If-None-Match)" : ""}`);
    if (u.origin !== BASE) return response(404, "", {});
    if (model.failPaths.has(u.pathname)) return response(500, "", {});
    const serve = (body: string) => document(body, ifNoneMatch, model.exposeEtag);
    const raw = model.raw.get(u.pathname);
    if (raw !== undefined) return serve(raw);
    switch (u.pathname) {
      case "/.well-known/canton-asset-feed.json":
        return serve(canonicalize(model.discovery));
      case "/methodology/example-equity-0.1":
        return serve(
          typeof model.methodology === "string"
            ? model.methodology
            : canonicalize(model.methodology),
        );
      case "/example-equity/archive/2026-12-31":
        return serve(canonicalize(model.archive));
      case "/example-equity/log":
        return serve(canonicalize(model.log));
      case "/example-equity/log/consistency":
        return serve(canonicalize(consistencyOf(model.log, Number(u.searchParams.get("from")))));
      case "/example-equity/feed.json": {
        const since = u.searchParams.get("since") ?? "start";
        const from = since === "start" ? 0 : Number(since.replace(/^i/, ""));
        const page = model.items.slice(from, from + model.pageSize);
        const to = from + page.length;
        const body = canonicalize({
          spec_version: "0.2",
          feed_id: "example-equity",
          publisher: example("feed.json").publisher as JsonValue,
          network: "devnet",
          generated_at: "2027-01-01T00:32:00Z",
          next: page.length === 0 ? since : `i${to}`,
          has_more: to < model.items.length,
          supersessions: [
            ...(from === 0 ? model.extraSupersessions : []),
            ...page.flatMap((i) =>
              typeof i.replaces === "string"
                ? [{ item_id: i.replaces, replaced_by: i.item_id }]
                : [],
            ),
          ],
          items: page,
        });
        return serve(body);
      }
      default:
        return response(404, "", {});
    }
  };
  return { fetch, log, model };
}
