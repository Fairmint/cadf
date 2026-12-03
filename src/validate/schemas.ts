import { type SchemaError, SchemaRegistry } from "./json-schema.js";
import { SCHEMAS } from "./spec.generated.js";

/** Base URI of the 0.x schemas. TODO(cadf-owner): placeholder host until the public repository exists. */
export const SCHEMA_BASE = "https://cadf.invalid/schema/0.1/";

export const SCHEMA_FILES = {
  common: "common.schema.json",
  item: "item.schema.json",
  feed: "feed.schema.json",
  discovery: "discovery.schema.json",
  archive: "archive.schema.json",
  methodology: "methodology.schema.json",
  profile: "profile.schema.json",
} as const;

export type DocumentKind = Exclude<keyof typeof SCHEMA_FILES, "common"> | "servedItem";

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
    kind === "servedItem"
      ? `${SCHEMA_BASE}${SCHEMA_FILES.item}#/$defs/served`
      : `${SCHEMA_BASE}${SCHEMA_FILES[kind]}`;
  return schemaRegistry().validate(id, value);
}
