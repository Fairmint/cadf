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
export const SCHEMA_BASE = "https://fairmint.github.io/cadf/schema/0.6/";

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
  Exclude<keyof typeof SCHEMA_FILES, "common"> | "servedItem" | "logConsistency";

/** Kinds defined inside another kind's schema file, by their JSON pointer there. */
const SUB_SCHEMAS = {
  servedItem: `${SCHEMA_FILES.item}#/$defs/served`,
  logConsistency: `${SCHEMA_FILES.log}#/$defs/consistency`,
} as const;

/** The entries of a document that a reader takes one by one, by their JSON pointer. */
const ENTRY_SCHEMAS = {
  discoveryFeed: `${SCHEMA_FILES.discovery}#/properties/feeds/items`,
  signingKey: `${SCHEMA_FILES.common}#/$defs/signingKey`,
  methodologyMetric: `${SCHEMA_FILES.methodology}#/$defs/metric`,
} as const;

/** Where those entries, and the items of an archive, stand in their document. */
const ENTRY_PATHS: { readonly [K in ParsedKind]?: RegExp } = {
  discovery: /^\$\.(?:feeds|signing_keys)\[[0-9]+\]\./,
  methodology: /^\$\.metrics\[[0-9]+\]\./,
  archive: /^\$\.snapshots\[[0-9]+\]\.items\[[0-9]+\]\./,
};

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

function schemaId(kind: DocumentKind): string {
  return kind === "servedItem" || kind === "logConsistency"
    ? `${SCHEMA_BASE}${SUB_SCHEMAS[kind]}`
    : `${SCHEMA_BASE}${SCHEMA_FILES[kind]}`;
}

/**
 * Validates a parsed CADF document against its JSON Schema. A member the
 * schema does not name is no error (SPEC.md 13): see `unknownMembers`.
 */
export function validateDocument(kind: DocumentKind, value: unknown): SchemaError[] {
  return schemaRegistry().validate(schemaId(kind), value);
}

/**
 * The members of a valid document that this version's schema does not name, as
 * paths: a later 0.x version's, or a typing error of the publisher's. A reader
 * ignores them (SPEC.md 13).
 */
export function unknownMembers(kind: DocumentKind, value: unknown): string[] {
  return schemaRegistry().unknownMembers(schemaId(kind), value);
}

/** One schema error as text: the JSON pointer of the value (`/` for the root), then the message. */
export function schemaProblem(e: SchemaError): string {
  return `${e.path || "/"} ${e.message}`;
}

/** The type of each kind of document `parseDocument` reads. */
export interface DocumentTypes {
  discovery: DiscoveryDocument;
  feed: FeedDocument;
  archive: ArchiveDocument;
  log: LogDocument;
  logConsistency: LogConsistencyDocument;
  methodology: Methodology;
  servedItem: CadfItem;
}

export type ParsedKind = keyof DocumentTypes;

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * The values of `entry` that this version does not know (SPEC.md 13), one
 * text each: an algorithm, a mode or a kind that a later version adds. A
 * reader refuses such an entry, and what depends on it, and reads the rest.
 */
export function unknownValues(kind: keyof typeof ENTRY_SCHEMAS, entry: unknown): string[] {
  return schemaRegistry()
    .validate(`${SCHEMA_BASE}${ENTRY_SCHEMAS[kind]}`, entry)
    .filter((e) => e.unknownValue)
    .map(schemaProblem);
}

/**
 * `parseDocument` for a document that another party wrote: one whose only
 * problems are values in its entries that this version does not know is read
 * (`unknownValues` finds them, and an archived item's own check).
 */
export function readDocument<K extends ParsedKind>(
  kind: K,
  value: unknown,
): Parsed<DocumentTypes[K]> {
  const parsed = validateDocument(kind, value);
  const entries = ENTRY_PATHS[kind];
  const errors = parsed.filter((e) => !(e.unknownValue && entries?.test(e.path)));
  if (errors.length > 0) return { ok: false, problems: parsed.map(schemaProblem) };
  return { ok: true, value: value as DocumentTypes[K] };
}

/** `value` typed as a document of `kind` when its JSON Schema accepts it, or the problems. */
export function parseDocument<K extends ParsedKind>(
  kind: K,
  value: unknown,
): Parsed<DocumentTypes[K]> {
  const errors = validateDocument(kind, value);
  if (errors.length > 0) return { ok: false, problems: errors.map(schemaProblem) };
  // The schema defines the type: a value it accepts is one.
  return { ok: true, value: value as DocumentTypes[K] };
}
