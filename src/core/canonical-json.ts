/**
 * RFC 8785 JSON Canonicalization Scheme (JCS).
 *
 * CADF documents carry no JSON numbers: every quantity is a decimal string
 * (SPEC.md, "Numbers"). The serializer therefore rejects numbers unless the
 * caller opts in with `{ numbers: "allow" }`, which serializes them as
 * RFC 8785 section 3.2.2.3 requires (the ECMAScript Number-to-String form).
 *
 * Strings with unpaired surrogates are rejected (RFC 8785 requires I-JSON).
 */

export type JsonPrimitive = string | boolean | null;
export type JsonValue = JsonPrimitive | number | JsonValue[] | { [key: string]: JsonValue };

/** A JSON value with no numbers anywhere in it, as every CADF document is. */
export type CadfJson = JsonPrimitive | CadfJson[] | { [key: string]: CadfJson };

export interface CanonicalizeOptions {
  /** `reject` (default) throws on any number; `allow` serializes them per RFC 8785. */
  numbers?: "reject" | "allow";
}

export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(`canonical JSON: ${message}`);
    this.name = "CanonicalJsonError";
  }
}

const SHORT_ESCAPES: Readonly<Record<number, string>> = {
  8: "\\b",
  9: "\\t",
  10: "\\n",
  12: "\\f",
  13: "\\r",
  34: '\\"',
  92: "\\\\",
};

/** Compares two strings by UTF-16 code units (RFC 8785 section 3.2.3). */
export function compareUtf16(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Index of the first unpaired surrogate in `value`, or -1. */
export function findUnpairedSurrogate(value: string): number {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return i;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return i;
  }
  return -1;
}

function serializeString(value: string, path: string): string {
  const unpaired = findUnpairedSurrogate(value);
  if (unpaired !== -1) {
    throw new CanonicalJsonError(`${path}: unpaired surrogate at index ${unpaired}`);
  }
  let out = '"';
  let runStart = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    const esc =
      SHORT_ESCAPES[unit] ?? (unit < 0x20 ? `\\u${unit.toString(16).padStart(4, "0")}` : undefined);
    if (esc !== undefined) {
      out += value.slice(runStart, i) + esc;
      runStart = i + 1;
    }
  }
  return `${out}${value.slice(runStart)}"`;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serialize(
  value: unknown,
  path: string,
  ancestors: Set<object>,
  numbers: "reject" | "allow",
): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return serializeString(value, path);
    case "number":
      if (numbers === "reject") {
        throw new CanonicalJsonError(`${path}: numbers are not allowed; use a decimal string`);
      }
      if (!Number.isFinite(value)) {
        throw new CanonicalJsonError(`${path}: non-finite number`);
      }
      // JSON.stringify implements the ECMAScript Number-to-String algorithm
      // that RFC 8785 section 3.2.2.3 adopts, and writes -0 as 0.
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new CanonicalJsonError(`${path}: unsupported value of type ${typeof value}`);
  }
  const obj = value as object;
  if (ancestors.has(obj)) throw new CanonicalJsonError(`${path}: value contains a cycle`);
  ancestors.add(obj);
  let out: string;
  if (Array.isArray(obj)) {
    // Array.from visits holes as undefined (map skips them), so a sparse array is refused.
    out = `[${Array.from(obj, (v, i) => serialize(v, `${path}[${i}]`, ancestors, numbers)).join(",")}]`;
  } else {
    if (!isPlainObject(obj)) throw new CanonicalJsonError(`${path}: only plain objects allowed`);
    const members: string[] = [];
    for (const key of Object.keys(obj).sort(compareUtf16)) {
      const member = obj[key];
      const childPath = `${path}.${key}`;
      if (member === undefined) throw new CanonicalJsonError(`${childPath}: undefined`);
      members.push(
        `${serializeString(key, childPath)}:${serialize(member, childPath, ancestors, numbers)}`,
      );
    }
    out = `{${members.join(",")}}`;
  }
  ancestors.delete(obj);
  return out;
}

/** Serializes `value` as RFC 8785 canonical JSON text. */
export function canonicalize(value: unknown, options: CanonicalizeOptions = {}): string {
  return serialize(value, "$", new Set(), options.numbers ?? "reject");
}

/** UTF-8 bytes of the canonical JSON text of `value`. */
export function canonicalBytes(value: unknown, options: CanonicalizeOptions = {}): Uint8Array {
  return new TextEncoder().encode(canonicalize(value, options));
}

/**
 * Strict JSON parser (RFC 8259 plus I-JSON): rejects duplicate member names,
 * unpaired surrogates, and, unless `numbers: "allow"`, any number. Use it on
 * received CADF documents instead of `JSON.parse`, which silently keeps the
 * last of two duplicate members.
 */
export function parseStrictJson(text: string, options: CanonicalizeOptions = {}): JsonValue {
  return parseCountedJson(text, options).value;
}

/**
 * `parseStrictJson`, with how many values the text holds, nested ones included.
 * It throws past `maxValues`: a parsed `{}` takes far more memory than its two
 * bytes. Not part of the public API.
 */
export function parseCountedJson(
  text: string,
  options: CanonicalizeOptions = {},
  maxValues = Number.POSITIVE_INFINITY,
): { readonly value: JsonValue; readonly values: number } {
  const numbers = options.numbers ?? "reject";
  let pos = 0;
  let values = 0;

  const fail = (message: string): never => {
    throw new CanonicalJsonError(`parse error at offset ${pos}: ${message}`);
  };
  const skipWs = (): void => {
    while (pos < text.length) {
      const c = text.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  };
  const expect = (literal: string): void => {
    if (text.startsWith(literal, pos)) pos += literal.length;
    else fail(`expected ${literal}`);
  };

  const parseString = (): string => {
    expect('"');
    let out = "";
    let runStart = pos;
    while (true) {
      if (pos >= text.length) fail("unterminated string");
      const c = text.charCodeAt(pos);
      if (c === 0x22) {
        out += text.slice(runStart, pos);
        pos++;
        break;
      }
      if (c < 0x20) fail("control character in string");
      if (c === 0x5c) {
        out += text.slice(runStart, pos);
        const e = text[pos + 1];
        pos += 2;
        switch (e) {
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          case "/":
            out += "/";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "u": {
            const hex = text.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad \\u escape");
            out += String.fromCharCode(Number.parseInt(hex, 16));
            pos += 4;
            break;
          }
          default:
            fail("bad escape");
        }
        runStart = pos;
        continue;
      }
      pos++;
    }
    const unpaired = findUnpairedSurrogate(out);
    if (unpaired !== -1) fail("unpaired surrogate in string");
    return out;
  };

  const parseValue = (depth: number): JsonValue => {
    if (depth > 256) fail("nesting too deep");
    if (++values > maxValues) fail(`more than ${maxValues} values`);
    skipWs();
    const c = text[pos];
    if (c === "{") {
      pos++;
      // defineProperty keeps a member named "__proto__" an own data member (as
      // with JSON.parse) instead of replacing the object's prototype.
      const obj: Record<string, JsonValue> = {};
      skipWs();
      if (text[pos] === "}") {
        pos++;
        return obj;
      }
      while (true) {
        skipWs();
        const key = parseString();
        if (Object.hasOwn(obj, key)) fail(`duplicate member ${JSON.stringify(key)}`);
        skipWs();
        expect(":");
        Object.defineProperty(obj, key, {
          value: parseValue(depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        skipWs();
        if (text[pos] === ",") {
          pos++;
          continue;
        }
        expect("}");
        return obj;
      }
    }
    if (c === "[") {
      pos++;
      const arr: JsonValue[] = [];
      skipWs();
      if (text[pos] === "]") {
        pos++;
        return arr;
      }
      while (true) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (text[pos] === ",") {
          pos++;
          continue;
        }
        expect("]");
        return arr;
      }
    }
    if (c === '"') return parseString();
    if (c === "t") {
      expect("true");
      return true;
    }
    if (c === "f") {
      expect("false");
      return false;
    }
    if (c === "n") {
      expect("null");
      return null;
    }
    const match = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(pos));
    if (match) {
      if (numbers === "reject") fail("numbers are not allowed; use a decimal string");
      pos += match[0].length;
      const n = Number(match[0]);
      if (!Number.isFinite(n)) fail("number out of range");
      return n;
    }
    return fail("unexpected character");
  };

  const value = parseValue(0);
  skipWs();
  if (pos !== text.length) fail("trailing characters");
  return { value, values };
}
