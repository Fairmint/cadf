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
  /** Set when the value is a string that a closed list (`enum`) does not name: a later version may. */
  unknownValue?: true;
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

/** Problems named in one document. Past them, its arrays and members are not read further. */
const MAX_PROBLEMS = 100;

/** The errors of one document, and whether they are enough to stop at. */
class ErrorList {
  readonly all: SchemaError[] = [];
  private others = 0;

  push(error: SchemaError): void {
    // A value of a later version may be no reason to refuse the document: it never hides one that is.
    if (!error.unknownValue) this.others++;
    this.all.push(error);
  }

  get isFull(): boolean {
    return this.others >= MAX_PROBLEMS;
  }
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

  /** Validates `value` against the schema registered as `id`; at about 100 problems it stops. */
  validate(id: string, value: unknown): SchemaError[] {
    const errors = new ErrorList();
    const { schema, baseId } = this.resolve(id, id);
    this.run(schema, value, "$", baseId, errors);
    if (errors.isFull) errors.push({ path: "$", message: "has more problems than are listed" });
    return errors.all;
  }

  /**
   * The members of `value`, at any depth, that the schema registered as `id`
   * does not name: a later version's, or a typing error. Never an error by
   * itself. Give it a value `validate` accepts.
   */
  unknownMembers(id: string, value: unknown): string[] {
    const found: string[] = [];
    this.collectUnknown([this.resolve(id, id)], value, "$", found);
    return found;
  }

  private collectUnknown(
    schemas: readonly { schema: Schema; baseId: string }[],
    value: unknown,
    path: string,
    found: string[],
  ): void {
    if (typeof value !== "object" || value === null) return;
    // Every schema that says something of this value, through references and combinations.
    const all: { schema: Exclude<Schema, boolean>; baseId: string }[] = [];
    const queue = [...schemas];
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { schema, baseId } = next;
      if (typeof schema === "boolean") continue;
      all.push({ schema, baseId });
      if (typeof schema.$ref === "string") queue.push(this.resolve(schema.$ref, baseId));
      for (const k of ["allOf", "anyOf", "oneOf"] as const)
        for (const s of (schema[k] ?? []) as Schema[]) queue.push({ schema: s, baseId });
      for (const k of ["then", "else"] as const)
        if (schema[k] !== undefined) queue.push({ schema: schema[k] as Schema, baseId });
    }
    if (Array.isArray(value)) {
      const items = all.flatMap(({ schema, baseId }) =>
        schema.items === undefined ? [] : [{ schema: schema.items as Schema, baseId }],
      );
      for (const [i, v] of value.entries()) this.collectUnknown(items, v, `${path}[${i}]`, found);
      return;
    }
    // A schema that names no member leaves them all open.
    const naming = all.filter(
      ({ schema: s }) => s.properties ?? s.patternProperties ?? s.additionalProperties,
    );
    if (naming.length === 0) return;
    for (const [k, v] of Object.entries(value)) {
      const children = naming.flatMap(({ schema: s, baseId }) => {
        const props = (s.properties ?? {}) as Record<string, Schema>;
        const own = [
          ...(Object.hasOwn(props, k) ? [props[k] as Schema] : []),
          ...Object.entries((s.patternProperties ?? {}) as Record<string, Schema>)
            .filter(([pattern]) => new RegExp(pattern, "u").test(k))
            .map(([, child]) => child),
        ];
        if (own.length === 0 && s.additionalProperties) own.push(s.additionalProperties as Schema);
        return own.map((schema) => ({ schema, baseId }));
      });
      if (children.length === 0) found.push(`${path}.${k}`);
      else this.collectUnknown(children, v, `${path}.${k}`, found);
    }
  }

  private run(
    schema: Schema,
    value: unknown,
    path: string,
    baseId: string,
    errors: ErrorList,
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
      const errs = new ErrorList();
      this.run(child, v, p, baseId, errs);
      return errs.all;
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
      errors.push({
        path,
        message: `must be one of ${JSON.stringify(s.enum)}`,
        ...(t === "string" ? { unknownValue: true as const } : {}),
      });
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
        if (errors.isFull) break;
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
        for (const [i, v] of arr.entries()) {
          if (errors.isFull) break;
          this.run(s.items as Schema, v, `${path}[${i}]`, baseId, errors);
        }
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
          if (errors.isFull) break;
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
