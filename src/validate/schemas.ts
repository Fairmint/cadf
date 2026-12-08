import type {
  ArchiveDocument,
  CadfItem,
  DiscoveryDocument,
  FeedDocument,
  LogConsistencyDocument,
  LogDocument,
} from "../core/types.js";
import type { Methodology } from "../publisher/types.js";
import { type SchemaError, SchemaRegistry } from "./json-schema.js";
import { SCHEMAS } from "./spec.generated.js";

/**
 * Base URI of the 0.x schemas. The demo site serves a copy of each schema at its id, but the
 * validator never fetches them: it uses the copies bundled with the package.
 */
export const SCHEMA_BASE = "https://fairmint.github.io/cadf/schema/0.2/";

export const SCHEMA_FILES = {
  common: "common.schema.json",
  item: "item.schema.json",
  feed: "feed.schema.json",
  discovery: "discovery.schema.json",
  archive: "archive.schema.json",
  log: "log.schema.json",
  methodology: "methodology.schema.json",
  profile: "profile.schema.json",
} as const;

export type DocumentKind =
  | Exclude<keyof typeof SCHEMA_FILES, "common">
  | "servedItem"
  | "logConsistency";

/** Kinds defined inside another kind's schema file, by their JSON pointer there. */
const SUB_SCHEMAS = {
  servedItem: `${SCHEMA_FILES.item}#/$defs/served`,
  logConsistency: `${SCHEMA_FILES.log}#/$defs/consistency`,
} as const;

let registry: SchemaRegistry | undefined;

export function schemaRegistry(): SchemaRegistry {
  if (registry) return registry;
  const r = new SchemaRegistry();
  for (const file of Object.values(SCHEMA_FILES)) {
    const schema = SCHEMAS[file];
    if (schema === undefined) throw new Error(`schema ${file} is not embedded; run bun run spec`);
    r.add(schema as Record<string, unknown>);
  }
  registry = r;
  return r;
}

/** Validates a parsed CADF document against its JSON Schema. */
export function validateDocument(kind: DocumentKind, value: unknown): SchemaError[] {
  const id =
    kind === "servedItem" || kind === "logConsistency"
      ? `${SCHEMA_BASE}${SUB_SCHEMAS[kind]}`
      : `${SCHEMA_BASE}${SCHEMA_FILES[kind]}`;
  return schemaRegistry().validate(id, value);
}

/** One schema error as text: the JSON pointer of the value (`/` for the root), then the message. */
export function schemaProblem(e: SchemaError): string {
  return `${e.path || "/"} ${e.message}`;
}

interface DocumentTypes {
  discovery: DiscoveryDocument;
  feed: FeedDocument;
  archive: ArchiveDocument;
  log: LogDocument;
  logConsistency: LogConsistencyDocument;
  methodology: Methodology;
  servedItem: CadfItem;
}

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * Checks `value` against the JSON Schema of `kind` and returns it typed, or
 * the schema's problems. The one place a schema-valid value becomes its
 * document type, so no caller needs a cast.
 */
export function parseDocument<K extends keyof DocumentTypes>(
  kind: K,
  value: unknown,
): Parsed<DocumentTypes[K]> {
  const errors = validateDocument(kind, value);
  if (errors.length > 0) return { ok: false, problems: errors.map(schemaProblem) };
  // The schema defines the type: a value it accepts is one.
  return { ok: true, value: value as DocumentTypes[K] };
}
