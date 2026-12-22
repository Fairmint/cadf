/** The service's small state files: one JSON document each, snake_case, replaced whole. */
import { errorText, isRecord } from "../internal/util.js";
import type { FileOps } from "./files.js";
import { replaceFile } from "./files.js";

type Snake<S extends string> = S extends `${infer Head}${infer Tail}`
  ? `${Head extends Lowercase<Head> ? Head : `_${Lowercase<Head>}`}${Snake<Tail>}`
  : S;

/** A flat record with its member names in snake_case, as persisted JSON has them. */
export type SnakeRecord<T> = { [K in keyof T as Snake<K & string>]: T[K] };

function renamed(record: object, name: (key: string) => string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [name(key), value]));
}

export function toSnake<T extends object>(record: T): SnakeRecord<T> {
  return renamed(record, (k) =>
    k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
  ) as SnakeRecord<T>;
}

export function fromSnake<T extends object>(record: SnakeRecord<T>): T {
  return renamed(record, (k) => k.replace(/_([a-z])/g, (_all, c: string) => c.toUpperCase())) as T;
}

/** The JSON object in `file`, or null when there is no file. Throws an error that names the file. */
export function readJsonFile(ops: FileOps, file: string): Record<string, unknown> | null {
  const body = ops.read(file);
  if (body === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch (e) {
    throw new Error(`${file} is not JSON (${errorText(e)})`);
  }
  if (!isRecord(value)) throw new Error(`${file} is not a JSON object`);
  return value;
}

/** `readJsonFile` for a document this version wrote: refuses another `format`. */
export function readStateFile(
  ops: FileOps,
  file: string,
  format: number,
): Record<string, unknown> | null {
  const value = readJsonFile(ops, file);
  if (value !== null && value.format !== format)
    throw new Error(`${file} has format ${String(value.format)}; this version reads ${format}`);
  return value;
}

/** The list `member` of a state file; empty only when there is no file: a file without it was damaged. */
export function readRecords<T extends object>(
  ops: FileOps,
  file: string,
  format: number,
  member: string,
): T[] {
  const state = readStateFile(ops, file, format);
  if (state === null) return [];
  const list = state[member];
  if (!Array.isArray(list) || !list.every(isRecord))
    throw new Error(`${file} has no list of ${member}; restore it from a backup`);
  return list.map((r) => fromSnake<T>(r as SnakeRecord<T>));
}

/** Two spaces, so that a person can read it. */
export function writeJsonFile(ops: FileOps, file: string, value: unknown): Promise<void> {
  return replaceFile(ops, file, `${JSON.stringify(value, null, 2)}\n`);
}
