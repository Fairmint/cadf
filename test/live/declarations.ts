/** Declarations of a feed `stock`, for the live tests. */
import type { DeclarationArgs } from "../../src/publisher/index.js";

export const hash = (digit: string) => digit.repeat(64);

export function declaration(overrides: Partial<DeclarationArgs> = {}): DeclarationArgs {
  return {
    feed_id: "stock",
    as_of: "2026-12-02T00:00:00Z",
    observers: [],
    spec_version: "0.5",
    profiles: ["example/0.1"],
    methodology_sha256: hash("a"),
    mode: "root",
    merkle_root: hash("b"),
    items: [],
    signing_key_id: "key",
    revision: "1",
    supersedes: null,
    history: { size: "1", root: hash("c"), previous: null },
    ...overrides,
  };
}

export const nextOf = (previous: string, overrides: Partial<DeclarationArgs> = {}) =>
  declaration({
    as_of: "2026-12-03T00:00:00Z",
    merkle_root: hash("d"),
    history: { size: "2", root: hash("e"), previous },
    ...overrides,
  });
