/**
 * Item and key times compare at full precision: a ledger records time in
 * microseconds, and `Date.parse` would round a later instant down to an
 * equal one.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { CadfItem, SigningKey } from "../src/core/types.js";
import { itemSignatureErrors, releaseProblems } from "../src/validate/index.js";
import { buildModel, must } from "./fixtures/feed-server.js";

let item: CadfItem;
let key: SigningKey;
let recordTime: string;

beforeAll(async () => {
  const model = await buildModel("https://feed.example");
  item = must(must(model.snapshots[0]).items[0]);
  key = must(model.discovery.signing_keys.find((k) => k.key_id === item.signature?.key_id));
  recordTime = must(item.evidence.anchor).record_time;
});

/** `recordTime` moved by `micros` microseconds, written with six fractional digits. */
function shifted(micros: number): string {
  const base = Date.parse(recordTime) * 1000 + micros;
  const seconds = Math.floor(base / 1_000_000);
  const fraction = String(base % 1_000_000).padStart(6, "0");
  return `${new Date(seconds * 1000).toISOString().slice(0, 19)}.${fraction}Z`;
}

describe("timestamps at full precision", () => {
  it("fails released_at one microsecond after the record time", () => {
    const at = (released_at: string) =>
      releaseProblems({ ...item, release: { ...item.release, released_at } }).errors;
    expect(at(shifted(0))).toEqual([]);
    expect(at(shifted(1))).toEqual([expect.stringMatching(/released_at .* is after/)]);
  });

  it("fails a released_at that is not a calendar instant", () => {
    const errors = releaseProblems({
      ...item,
      release: { ...item.release, released_at: "2027-02-30T00:31:00Z" },
    }).errors;
    expect(errors).toEqual(["released_at 2027-02-30T00:31:00Z is not an RFC 3339 UTC timestamp"]);
  });

  it("fails a key that becomes valid one microsecond after the record time", () => {
    const keys = (valid_from: string) => new Map([[key.key_id, { ...key, valid_from }]]);
    expect(itemSignatureErrors(item, keys(shifted(0)))).toEqual([]);
    expect(itemSignatureErrors(item, keys(shifted(1)))).toEqual([
      expect.stringMatching(/outside key .*'s validity/),
    ]);
  });
});
