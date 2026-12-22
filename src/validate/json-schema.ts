/**
 * A small JSON Schema 2020-12 validator covering the keywords the CADF
 * schemas use, so the package needs no runtime dependency. An unsupported
 * keyword is an error when a schema is registered, never silently ignored.
 */

type Schema = boolean | { [k: string]: unknown };

const ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "$defs",
  "$comment",
  "title",
  "description",
  "examples",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  "format",
]);
const ASSERTIONS = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "pattern",
  "minLength",
  "maxLength",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
]);

export interface SchemaError {
  path: string;
  message: string;
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return (
    ka.length === kb.length &&
    ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/** The same text for two JSON values exactly when `deepEqual` finds them equal. */
function equalityKey(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v: unknown) =>
      typeof v === "object" && v !== null && !Array.isArray(v)
        ? Object.fromEntries(
            // An array of entries, not the object itself: integer-like keys keep no order.
            Object.keys(v)
              .sort()
              .map((k, i) => [`${i}:${k}`, (v as Record<string, unknown>)[k]]),
          )
        : v,
    ) ?? "undefined"
  );
}

/** Graphemes are not counted: lengths are Unicode code points, as JSON Schema says. */
function codePointLength(s: string): number {
  return [...s].length;
}

export class SchemaRegistry {
  private readonly byId = new Map<string, Schema>();

  /** Registers a schema under its `$id`. Throws on unsupported keywords. */
  add(schema: Record<string, unknown>): void {
    const id = schema.$id;
    if (typeof id !== "string") throw new Error("schema needs a string $id");
    this.check(schema, id);
    this.byId.set(id, schema);
  }

  private check(schema: unknown, where: string): void {
    if (typeof schema === "boolean") return;
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
      throw new Error(`${where}: schema must be an object or boolean`);
    }
    for (const [k, v] of Object.entries(schema)) {
      if (!ANNOTATIONS.has(k) && !ASSERTIONS.has(k)) {
        throw new Error(`${where}: unsupported keyword ${k}`);
      }
      if (k === "$defs" || k === "properties" || k === "patternProperties") {
        for (const [n, s] of Object.entries(v as object)) this.check(s, `${where}/${k}/${n}`);
      } else if (k === "allOf" || k === "anyOf" || k === "oneOf") {
        (v as unknown[]).forEach((s, i) => {
          this.check(s, `${where}/${k}/${i}`);
        });
      } else if (
        ["items", "additionalProperties", "propertyNames", "not", "if", "then", "else"].includes(k)
      ) {
        this.check(v, `${where}/${k}`);
      }
    }
  }

  private resolve(ref: string, baseId: string): { schema: Schema; baseId: string } {
    const [uriPart, fragment = ""] = ref.split("#", 2) as [string, string?];
    let targetId = baseId;
    if (uriPart !== "") {
      targetId = new URL(uriPart, baseId).href;
    }
    let schema = this.byId.get(targetId);
    if (schema === undefined) throw new Error(`unresolved $ref ${ref} from ${baseId}`);
    if (fragment !== "") {
      if (!fragment.startsWith("/")) throw new Error(`only JSON pointer fragments: ${ref}`);
      for (const raw of fragment.slice(1).split("/")) {
        const part = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
        schema = (schema as Record<string, unknown>)[part] as Schema;
        if (schema === undefined) throw new Error(`unresolved $ref ${ref}`);
      }
    }
    return { schema, baseId: targetId };
  }

  /** Validates `value` against the schema registered as `id`. */
  validate(id: string, value: unknown): SchemaError[] {
    const errors: SchemaError[] = [];
    const { schema, baseId } = this.resolve(id, id);
    this.run(schema, value, "$", baseId, errors);
    return errors;
  }

  private run(
    schema: Schema,
    value: unknown,
    path: string,
    baseId: string,
    errors: SchemaError[],
  ): void {
    if (schema === true) return;
    if (schema === false) {
      errors.push({ path, message: "no value is allowed here" });
      return;
    }
    const s = schema;
    const fail = (message: string): void => {
      errors.push({ path, message });
    };
    const sub = (child: Schema, v: unknown, p: string): SchemaError[] => {
      const errs: SchemaError[] = [];
      this.run(child, v, p, baseId, errs);
      return errs;
    };

    if (typeof s.$ref === "string") {
      const target = this.resolve(s.$ref, baseId);
      this.run(target.schema, value, path, target.baseId, errors);
    }
    const t = typeOf(value);
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
      const ok = types.some((ty) => ty === t || (ty === "number" && t === "integer"));
      if (!ok) {
        fail(`expected ${types.join(" or ")}, got ${t}`);
        return;
      }
    }
    if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, value))) {
      fail(`must be one of ${JSON.stringify(s.enum)}`);
    }
    if ("const" in s && !deepEqual(s.const, value)) fail(`must equal ${JSON.stringify(s.const)}`);

    if (t === "string") {
      const str = value as string;
      if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(str)) {
        fail(`does not match ${s.pattern}`);
      }
      if (typeof s.minLength === "number" && codePointLength(str) < s.minLength) {
        fail(`shorter than ${s.minLength}`);
      }
      if (typeof s.maxLength === "number" && codePointLength(str) > s.maxLength) {
        fail(`longer than ${s.maxLength}`);
      }
    }

    if (t === "object") {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      const props = (s.properties ?? {}) as Record<string, Schema>;
      const patterns = Object.entries((s.patternProperties ?? {}) as Record<string, Schema>).map(
        ([p, sch]) => [new RegExp(p, "u"), sch] as const,
      );
      for (const r of (s.required ?? []) as string[]) {
        if (!Object.hasOwn(obj, r)) fail(`missing required member ${r}`);
      }
      if (s.dependentRequired) {
        for (const [k, deps] of Object.entries(s.dependentRequired as Record<string, string[]>)) {
          if (Object.hasOwn(obj, k)) {
            for (const d of deps) if (!Object.hasOwn(obj, d)) fail(`${k} requires ${d}`);
          }
        }
      }
      if (typeof s.minProperties === "number" && keys.length < s.minProperties) {
        fail(`fewer than ${s.minProperties} members`);
      }
      if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) {
        fail(`more than ${s.maxProperties} members`);
      }
      for (const k of keys) {
        const childPath = `${path}.${k}`;
        let matched = false;
        if (Object.hasOwn(props, k)) {
          matched = true;
          this.run(props[k] as Schema, obj[k], childPath, baseId, errors);
        }
        for (const [re, sch] of patterns) {
          if (re.test(k)) {
            matched = true;
            this.run(sch, obj[k], childPath, baseId, errors);
          }
        }
        if (!matched && s.additionalProperties !== undefined) {
          if (s.additionalProperties === false) {
            errors.push({ path: childPath, message: "member is not allowed" });
          } else {
            this.run(s.additionalProperties as Schema, obj[k], childPath, baseId, errors);
          }
        }
        if (s.propertyNames !== undefined) {
          this.run(s.propertyNames as Schema, k, `${childPath}(name)`, baseId, errors);
        }
      }
    }

    if (t === "array") {
      const arr = value as unknown[];
      if (s.items !== undefined) {
        arr.forEach((v, i) => {
          this.run(s.items as Schema, v, `${path}[${i}]`, baseId, errors);
        });
      }
      if (typeof s.minItems === "number" && arr.length < s.minItems) {
        fail(`fewer than ${s.minItems} items`);
      }
      if (typeof s.maxItems === "number" && arr.length > s.maxItems) {
        fail(`more than ${s.maxItems} items`);
      }
      if (s.uniqueItems === true) {
        // One pass: a hostile page can hold very many items. Each repeat names the first.
        const first = new Map<string, number>();
        for (const [j, item] of arr.entries()) {
          const key = equalityKey(item);
          const i = first.get(key);
          if (i === undefined) first.set(key, j);
          else fail(`items ${i} and ${j} are equal`);
        }
      }
    }

    if (Array.isArray(s.allOf)) {
      for (const child of s.allOf as Schema[]) this.run(child, value, path, baseId, errors);
    }
    if (Array.isArray(s.anyOf)) {
      if (!(s.anyOf as Schema[]).some((child) => sub(child, value, path).length === 0)) {
        fail("matches none of anyOf");
      }
    }
    if (Array.isArray(s.oneOf)) {
      const n = (s.oneOf as Schema[]).filter(
        (child) => sub(child, value, path).length === 0,
      ).length;
      if (n !== 1) fail(`matches ${n} of oneOf, expected exactly 1`);
    }
    if (s.not !== undefined && sub(s.not as Schema, value, path).length === 0) {
      fail("matches a schema it must not match");
    }
    if (s.if !== undefined) {
      const branch = sub(s.if as Schema, value, path).length === 0 ? s.then : s.else;
      if (branch !== undefined) this.run(branch as Schema, value, path, baseId, errors);
    }
  }
}
