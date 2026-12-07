/**
 * The one place a schema-valid value becomes its document type. Every
 * document the consumer reads goes through `parseDocument`, so no other
 * module needs a cast to reach a typed document.
 */
import type { ArchiveDocument, CadfItem, DiscoveryDocument, FeedDocument } from "../core/types.js";
import type { Methodology } from "../publisher/types.js";
import { validateDocument } from "../validate/schemas.js";

interface DocumentTypes {
  discovery: DiscoveryDocument;
  feed: FeedDocument;
  archive: ArchiveDocument;
  methodology: Methodology;
  servedItem: CadfItem;
}

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problems: readonly string[] };

/** Checks `value` against the JSON Schema of `kind` and returns it typed, or the schema's problems. */
export function parseDocument<K extends keyof DocumentTypes>(
  kind: K,
  value: unknown,
): Parsed<DocumentTypes[K]> {
  const errors = validateDocument(kind, value);
  if (errors.length > 0)
    return { ok: false, problems: errors.map((e) => `${e.path || "/"} ${e.message}`) };
  // The schema defines the type: a value it accepts is one.
  return { ok: true, value: value as DocumentTypes[K] };
}
