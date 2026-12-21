/**
 * A feed that moves from Ed25519 to ML-DSA-65 by key rotation (SPEC 7): the
 * earlier items keep verifying under the retired key, the later ones verify
 * under the new one, for the validator and for a consumer.
 */
import { describe, expect, it } from "vitest";
import { followFeed } from "../../src/consumer/index.js";
import {
  type CadfItem,
  mlDsa65PublicKeyFromSeed,
  mlDsa65SeedSigner,
  type SigningKey,
} from "../../src/core/index.js";
import { runThrough } from "../../src/publisher/index.js";
import { activeKeyFor, createFeedHandler } from "../../src/server/index.js";
import { formatReport, validateFeed } from "../../src/validate/index.js";
import { BASE_PATH, BASE_URL, httpClient, publishedFeed } from "./fixture.js";

const seed = new Uint8Array(32).fill(13);

async function rotatedFeed() {
  const feed = await publishedFeed();
  const old = await feed.context.activeKey();
  if (!old) throw new Error("the fixture has an active key");
  const cutover = "2027-01-03T12:00:00Z";
  const retired: SigningKey = {
    key_id: old.keyId,
    alg: old.alg,
    public_key: old.publicKey,
    status: "retired",
    valid_from: "2026-11-01T00:00:00Z",
    valid_until: cutover,
  };
  const active = activeKeyFor(
    feed.methodology.feed_id,
    mlDsa65PublicKeyFromSeed(seed),
    "ml-dsa-65",
  );
  feed.ctx.adapters.signer = mlDsa65SeedSigner(active.keyId, seed);
  (feed.ctx.adapters.clock as unknown as { advance(ms: number): void }).advance(24 * 3600_000);
  await runThrough(feed.ctx, "2027-01-03");
  const context = {
    ...feed.context,
    config: { ...feed.context.config, configuredKeys: [retired] },
    activeKey: async () => active,
  };
  return { context, retired, active };
}

describe("rotation from Ed25519 to ML-DSA-65", () => {
  it("passes the validator from the feed's start, across the rotation", async () => {
    const { context } = await rotatedFeed();
    const report = await validateFeed({
      baseUrl: BASE_URL,
      http: httpClient(() => context),
      since: "start",
    });
    expect(report.ok, formatReport(report)).toBe(true);
  });

  it("serves both keys, and a consumer verifies the items of each", async () => {
    const { context, retired, active } = await rotatedFeed();
    const handler = createFeedHandler(context, { basePath: BASE_PATH });
    const feed = followFeed(BASE_URL, {
      fetch: async (input, init) => handler(new Request(input, init)),
    });
    const { items } = await feed.sync();
    expect(items.filter((i) => !i.ok).map((i) => i.problems)).toEqual([]);
    const algs = new Map(
      items.map((i) => {
        const { signature } = i.raw as unknown as CadfItem;
        return [signature?.key_id, signature?.alg];
      }),
    );
    expect(algs).toEqual(
      new Map([
        [retired.key_id, "ed25519"],
        [active.keyId, "ml-dsa-65"],
      ]),
    );
  });

  it("fails the new items when their key is published under the wrong algorithm", async () => {
    const { context, retired, active } = await rotatedFeed();
    // A well-formed Ed25519 key under the new key's id, so discovery itself is valid.
    const wrong = { keyId: active.keyId, alg: "ed25519" as const, publicKey: retired.public_key };
    const report = await validateFeed({
      baseUrl: BASE_URL,
      http: httpClient(() => ({ ...context, activeKey: async () => wrong })),
      since: "start",
    });
    expect(report.ok).toBe(false);
    expect(formatReport(report)).toContain(
      `signature alg ml-dsa-65 is not key ${active.keyId}'s alg ed25519`,
    );
  });
});
