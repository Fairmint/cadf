/** Small helpers shared across modules; not part of the public API. */

/** The message of a thrown value. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `item_id` of a raw item, when it has a string one. */
export function itemIdOf(raw: unknown): string | null {
  return isRecord(raw) && typeof raw.item_id === "string" ? raw.item_id : null;
}
