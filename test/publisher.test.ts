import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Hex, utf8 } from "../src/core/index.js";
import { verifyItemAnchor, verifyItemSignature } from "../src/core/item.js";
import { ed25519SeedSigner, mlDsa65SeedSigner, type Signer } from "../src/core/signing.js";
import type { ArchiveDocument, ArchiveSnapshot, CadfItem } from "../src/core/types.js";
import {
  archiveMethodologyKey,
  archiveSnapshotKey,
  type Contribution,
  dailySumSource,
  datedListSource,
  errorContext,
  fixtureSource,
  type LedgerClient,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  methodologyHash,
  nextCorrectionRevision,
  type PublisherConfig,
  type PublisherContext,
  PublisherError,
  parseMethodology,
  previewNextReleases,
  runCorrection,
  runSnapshot,
  runThrough,
  SignatureInvalidError,
  STEPS,
  StepConflictError,
  type StepName,
  type Store,
  snapshotReport,
} from "../src/publisher/index.js";
import { decideMetric, isScheduled } from "../src/rules/index.js";
import { validateDocument } from "../src/validate/index.js";
import { ledgerWith, logMethodsOf } from "./helpers/delegate.js";
import { EXAMPLE_ASSET } from "./helpers/feed.js";
import { isTrial } from "./helpers/signer.js";
import { addDays, at, daysBetween } from "./helpers/time.js";

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

const methodologyText = readFileSync(
  new URL("../spec/examples/methodology.json", import.meta.url),
  "utf8",
);

const FEED_START = "2026-06-02T00:00:00Z";
const day = (asOf: string) => daysBetween(FEED_START, asOf);
const isQuarterStart = (asOf: string) =>
  isScheduled({ every: "P3M", from: "2026-01-01T00:00:00Z" }, asOf);

/** Fixture companies: slow growth, and a large arrival on a given day. */
function companies(
  asOf: string,
  arrival?: { from: string; disclosure: Contribution["disclosure"] },
): Contribution[] {
  const d = Math.max(0, day(asOf));
  const cs: Contribution[] = Array.from({ length: 12 }, (_, i) => ({
    contributor_id: `co-${i}`,
    value: String(20_000_000 + i * 3_000_000 + d * 150_000 * (1 + (i % 3))),
    disclosure: null,
  }));
  if (arrival && asOf >= arrival.from) {
    cs.push({ contributor_id: "co-big", value: "250000000", disclosure: arrival.disclosure });
  }
  return cs;
}

interface Env {
  ctx: PublisherContext;
  store: MemoryStore;
  ledger: MemoryLedger;
  archive: MemoryArchive;
  clock: ManualClock;
  signer: Signer;
  overrides: Map<string, string>;
}

function makeEnv(
  opts: {
    methodology?: Methodology;
    config?: Partial<PublisherConfig>;
    arrival?: { from: string; disclosure: Contribution["disclosure"] };
    store?: (s: MemoryStore) => Store;
    ledger?: (l: MemoryLedger) => LedgerClient;
    signer?: Signer;
  } = {},
): Env {
  const methodology = opts.methodology ?? parseMethodology(methodologyText);
  const clock = new ManualClock("2027-01-01T00:31:00Z");
  const store = new MemoryStore();
  const ledger = new MemoryLedger(clock);
  const archive = new MemoryArchive();
  const signer = opts.signer ?? ed25519SeedSigner("test-key-1", new Uint8Array(32).fill(7));
  const overrides = new Map<string, string>();
  let saltCounter = 0;
  const count = (base: number, perDay: number) =>
    fixtureSource(
      (key, asOf) =>
        overrides.get(`${key}@${asOf}`) ?? String(base + Math.floor(day(asOf) * perDay)),
    );
  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      methodologyUrl: (name) => `https://feed.example.test/methodology/${name}`,
      observers: [],
      schedule: { every: "P1D", from: FEED_START },
      ...opts.config,
    },
    adapters: {
      sources: {
        "example.issuers": count(40, 0.5),
        "example.registers": count(30, 0.4),
        dated_list: datedListSource,
        "example.valuations": fixtureSource((_k, asOf) => {
          const contributions = companies(asOf, opts.arrival);
          return {
            value: String(contributions.reduce((s, c) => s + BigInt(c.value), 0n)),
            contributions,
          };
        }),
        "example.holders": count(12_000, 37),
        "example.share_issuances": dailySumSource(
          (key, date) =>
            overrides.get(`${key}@${date}`) ?? String(1_000 + 10 * day(`${date}T00:00:00Z`)),
        ),
        "example.transactions": dailySumSource(() => "3"),
      },
      store: opts.store ? opts.store(store) : store,
      ledger: opts.ledger ? opts.ledger(ledger) : ledger,
      signer,
      archive,
      clock,
      salt: () => sha256Hex(utf8(`salt-${saltCounter++}`)),
    },
  };
  return { ctx, store, ledger, archive, clock, signer, overrides };
}

const byMetric = (items: readonly CadfItem[], key: string) => items.find((i) => i.metric === key);

async function checkServed(env: Env, items: readonly CadfItem[], root: string) {
  const pub = await env.signer.publicKey();
  for (const item of items) {
    expect(validateDocument("servedItem", item)).toEqual([]);
    expect(verifyItemAnchor(item, root)).toMatchObject({ ok: true });
    expect(verifyItemSignature(item, pub)).toBe(true);
    // No contributor-level data is ever in a public item.
    expect(JSON.stringify(item)).not.toMatch(/co-\d|co-big|contribut/);
  }
}

describe("end-to-end snapshot (in memory)", () => {
  it("saves and archives no signature the signer's public key does not verify", async () => {
    const env = makeEnv();
    const good = env.signer.sign;
    const { signer } = env.ctx.adapters;
    Object.assign(signer, {
      sign: async (m: Uint8Array) => (isTrial(m) ? good(m) : new Uint8Array(64)),
    });
    const error = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignatureInvalidError);
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(errorContext(error)).toMatchObject({ code: "signature_invalid", step: "sign" });
    const saved = await env.store.loadSnapshot({
      feed_id: "example-equity",
      as_of: "2027-01-01T00:00:00Z",
      revision: 1,
    });
    expect(saved?.anchor).toBeDefined();
    expect(saved?.sign).toBeUndefined();
    // With the signer repaired, the same snapshot is signed and published, anchored once.
    Object.assign(signer, { sign: good });
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    expect(r.status).toBe("published");
    expect(r.state.anchor).toEqual(saved?.anchor);
  });

  it("writes nothing to the ledger while the signer cannot sign the snapshot", async () => {
    const env = makeEnv();
    const day = "2027-01-01T00:00:00Z";
    const { signer } = env.ctx.adapters;
    for (const sign of [
      () => Promise.reject(new Error("message too long")),
      async () => new Uint8Array(64),
    ]) {
      Object.assign(signer, { sign });
      const error = await runSnapshot(env.ctx, day).catch((e: unknown) => e);
      expect(errorContext(error)).toMatchObject({ step: "sign" });
      expect(env.ledger.declarations).toEqual([]);
      expect(await env.store.loadLog("example-equity")).toEqual([]);
    }
    // Nothing names the key yet, so another one can publish the day.
    const next = ed25519SeedSigner("test-key-2", new Uint8Array(32).fill(8));
    let longest = 0;
    env.ctx.adapters.signer = {
      keyId: next.keyId,
      alg: next.alg,
      publicKey: () => next.publicKey(),
      sign: (m) => {
        if (isTrial(m)) longest = m.length;
        // The trial is no shorter than what the snapshot needs signed (the memory ledger's
        // contract ids are shorter than Canton's).
        expect(m.length).toBeLessThanOrEqual(longest);
        return next.sign(m);
      },
    };
    expect((await runSnapshot(env.ctx, day)).status).toBe("published");
    expect(longest).toBeGreaterThan(0);
  });

  it("signs with a signer that may not read its public key", async () => {
    const env = makeEnv();
    Object.assign(env.ctx.adapters.signer, {
      publicKey: () => Promise.reject(new Error("access denied")),
    });
    expect((await runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).status).toBe("published");
  });

  it("runs the seven steps and produces a valid, anchored, signed snapshot", async () => {
    const env = makeEnv();
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    expect(r.status).toBe("published");
    for (const step of STEPS) expect(r.state[step]).toBeDefined();

    const items = must(r.state.sign).items;
    expect(items.map((i) => i.metric).sort()).toEqual([
      "equity-aggregate/holders_count",
      "equity-aggregate/shares_issued",
      "equity-aggregate/valuation_usd",
      "example.com/issuers_count",
      "example.com/products_count",
      "example.com/registers_count",
    ]);
    // The flow's first release covers its series start, the snapshot's day.
    const issued = must(byMetric(items, "equity-aggregate/shares_issued"));
    expect(issued.period_start).toBe("2026-12-31T00:00:00Z");
    expect(issued.period_end).toBe("2027-01-01T00:00:00Z");
    expect(issued.release.value_as_of).toBe("2027-01-01T00:00:00Z");
    expect(byMetric(items, "equity-aggregate/holders_count")?.period_start).toBeUndefined();
    // The frozen extension metric is never published, and its source is not called.
    expect(
      must(r.state.compute).values.some(
        (v) => v.metric_key === `example.com/transactions_count:${EXAMPLE_ASSET}`,
      ),
    ).toBe(false);
    expect(must(r.state.commit).tree_size).toBe(6);
    await checkServed(env, items, must(r.state.commit).root);

    const valuation = must(byMetric(items, "equity-aggregate/valuation_usd"));
    expect(valuation.item_id).toBe(
      "example-equity:equity-aggregate/valuation_usd:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z",
    );
    expect(valuation.as_of).toBe("2027-01-01T00:00:00Z");
    expect(valuation.release).toEqual({
      value_as_of: "2027-01-01T00:00:00Z",
      released_at: "2027-01-01T00:31:00Z",
      next_release_not_before: "2027-04-01T00:00:00Z",
    });
    expect(valuation.privacy?.suppression).toBe(
      "round_down-100000000; never_decrease; large_change_holdout; max_share-0.3",
    );
    expect(BigInt(must(valuation.value)) % 100_000_000n).toBe(0n);
    expect(must(byMetric(items, "example.com/products_count")).value).toBe("1");

    // One declaration with the deterministic command id and the snapshot's root.
    expect(env.ledger.declarations).toHaveLength(1);
    const decl = must(env.ledger.declarations[0]);
    expect(decl.commandId).toBe("cadf-example-equity-2027-01-01T00:00:00Z-r1");
    expect(decl.args.merkle_root).toBe(must(r.state.commit).root);
    expect(decl.args.methodology_sha256).toBe(methodologyHash(env.ctx.methodology));
    expect(decl.args.items).toEqual([]);
    expect(decl.args.supersedes).toBeNull();

    // Archive: methodology byte for byte as hashed, and a schema-valid archive entry.
    const mText = must(env.archive.text(archiveMethodologyKey(env.ctx.methodology)));
    expect(sha256Hex(utf8(mText))).toBe(methodologyHash(env.ctx.methodology));
    const snap = JSON.parse(must(env.archive.text(archiveSnapshotKey(r.key)))) as ArchiveSnapshot;
    const doc: ArchiveDocument = {
      spec_version: "0.6",
      feed_id: "example-equity",
      as_of: "2027-01-01T00:00:00Z",
      snapshots: [snap],
    };
    expect(validateDocument("archive", doc)).toEqual([]);
    expect(snap.items).toEqual(items);

    // The restricted report names the decision, not contributors.
    const report = snapshotReport(r.state);
    expect(report.metrics).toHaveLength(7);
    expect(report.summary.join("\n")).not.toContain("co-");
  });

  it("full mode puts one entry per leaf in the declaration", async () => {
    const env = makeEnv({ config: { mode: "full" } });
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    const entries = must(env.ledger.declarations[0]).args.items;
    expect(entries).toHaveLength(must(r.state.commit).tree_size);
    for (const [i, leaf] of must(r.state.commit).leaves.entries()) {
      expect(entries[i]).toBe(`${leaf.salt}:${leaf.hashed_text}`);
    }
    await checkServed(env, must(r.state.sign).items, must(r.state.commit).root);
  });

  it("holds a quarterly metric on the next day and releases daily metrics", async () => {
    const env = makeEnv();
    const first = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.set("2027-01-02T00:31:00Z");
    const next = await runSnapshot(env.ctx, "2027-01-02T00:00:00Z");
    const v0 = must(byMetric(must(first.state.sign).items, "equity-aggregate/valuation_usd"));
    const v1 = must(byMetric(must(next.state.sign).items, "equity-aggregate/valuation_usd"));
    expect(v1.value).toBe(v0.value);
    expect(v1.release.value_as_of).toBe(v0.release.value_as_of);
    expect(v1.release.released_at).toBe(v0.release.released_at);
    expect(v1.release.next_release_not_before).toBe("2027-04-01T00:00:00Z");
    expect(v1.item_id).toBe(
      "example-equity:equity-aggregate/valuation_usd:registry-scoped/example%3Aall-registers:all:2027-01-02T00:00:00Z",
    );
    const i1 = must(byMetric(must(next.state.sign).items, "example.com/issuers_count"));
    expect(i1.release.value_as_of).toBe("2027-01-02T00:00:00Z");
    expect(i1.release.released_at).toBe("2027-01-02T00:31:00Z");
  });

  it("skips a day on which no metric has been released (empty snapshot)", async () => {
    const m = parseMethodology(methodologyText);
    const only = {
      ...m,
      name: "quarterly-only",
      // The daily metric that selects the holdout's step is not in this file.
      metrics: m.metrics
        .filter((x) => x.rule?.schedule)
        .map((x) => ({
          ...x,
          rule: { schedule: { every: "P3M", from: "2027-01-01T00:00:00Z" } },
        })),
    };
    const env = makeEnv({ methodology: only });
    const r = await runSnapshot(env.ctx, "2026-11-16T00:00:00Z");
    expect(r.status).toBe("empty");
    // Asked again, there is still no snapshot of that instant.
    expect((await runSnapshot(env.ctx, "2026-11-16T00:00:00Z")).status).toBe("empty");
    expect(env.ledger.declarations).toHaveLength(0);
  });
});

/** A store that persists a step and then fails once, like a crash right after the write. */
function crashAfter(step: StepName) {
  return (inner: MemoryStore): Store => {
    let crashed = false;
    return {
      openSnapshot: (k, s) => inner.openSnapshot(k, s),
      loadSnapshot: (k) => inner.loadSnapshot(k),
      loadPreviousRelease: (f, m, d) => inner.loadPreviousRelease(f, m, d),
      listSnapshots: (f, a, b) => inner.listSnapshots(f, a, b),
      latestWithdrawal: (f, m, d) => inner.latestWithdrawal(f, m, d),
      discardCompute: (k) => inner.discardCompute(k),
      latestDecided: (f) => inner.latestDecided(f),
      ...logMethodsOf(inner),
      async saveStep(k, s, o) {
        await inner.saveStep(k, s, o);
        if (s === step && !crashed) {
          crashed = true;
          throw new Error(`injected crash after ${s}`);
        }
      },
    };
  };
}

describe("crash recovery", () => {
  for (const step of STEPS) {
    it(`resumes after a crash after ${step} with exactly one declaration`, async () => {
      const env = makeEnv({ store: crashAfter(step) });
      await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/injected crash/);
      env.clock.advance(3_600_000);
      const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
      // Nothing was left to do after its last step.
      expect(r.status).toBe(step === "publish" ? "exists" : "published");
      expect(env.ledger.declarations).toHaveLength(1);
      await checkServed(env, must(r.state.sign).items, must(r.state.commit).root);
      // A third run changes nothing.
      const again = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
      expect(again.state).toEqual(r.state);
      expect(env.ledger.declarations).toHaveLength(1);
    });
  }

  // Hedged ML-DSA signatures differ each time, so a resumed run that signed again would serve and
  // archive two versions of one item.
  it.each(["sign", "archive"] as const)(
    "keeps the saved hedged ML-DSA signatures after a crash after %s",
    async (step) => {
      const signer = mlDsa65SeedSigner("test-key-2", new Uint8Array(32).fill(7));
      const env = makeEnv({ store: crashAfter(step), signer });
      await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/injected crash/);
      const saved = must(env.store.list(env.ctx.methodology.feed_id)[0]?.sign).items;
      expect(saved[0]?.signature?.alg).toBe("ml-dsa-65");

      const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
      expect(r.status).toBe("published");
      expect(must(r.state.sign).items).toEqual(saved);
      await checkServed(env, saved, must(r.state.commit).root);
      const archived = [...env.archive.objects.keys()].map((k) => must(env.archive.text(k)));
      for (const item of saved) {
        const sig = must(item.signature).sig;
        expect(archived.some((body) => body.includes(sig))).toBe(true);
      }
    },
  );

  it("resumes when the ledger created the contract but the reply was lost", async () => {
    let lost = false;
    const env = makeEnv({
      ledger: (inner) =>
        ledgerWith(inner, {
          async createDeclaration(args, id) {
            const ref = await inner.createDeclaration(args, id);
            if (!lost) {
              lost = true;
              throw new Error("injected timeout");
            }
            return ref;
          },
        }),
    });
    await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/injected timeout/);
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    expect(r.status).toBe("published");
    expect(env.ledger.calls).toBe(2);
    expect(env.ledger.declarations).toHaveLength(1);
    expect(must(r.state.anchor).contract_id).toBe(must(env.ledger.declarations[0]).ref.contract_id);
  });

  it("archives the same bytes again when the methodology's URL changed after a lost reply", async () => {
    const env = makeEnv();
    env.ctx.adapters.archive = {
      put: async (key, body, type) => {
        const stored = await env.archive.put(key, body, type);
        if (key.endsWith("/r1.json")) throw new Error("the reply was lost");
        return stored;
      },
    };
    await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/reply was lost/);

    env.ctx.adapters.archive = env.archive;
    env.ctx.config.methodologyUrl = (name) => `https://moved.example.test/methodology/${name}`;
    const { state } = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    const archived = JSON.parse(must(env.archive.text(archiveSnapshotKey(state.key))));
    expect(archived.methodology_url).toBe(must(state.sign?.items[0]).evidence.methodology);
  });

  it("never lets a resumed run change a saved step", async () => {
    const env = makeEnv();
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    const changed = { ...must(r.state.publish), published_at: "2030-01-01T00:00:00Z" };
    await expect(env.store.saveStep(r.key, "publish", changed)).rejects.toThrow(StepConflictError);
  });

  it("recomputes a snapshot computed but not decided under an earlier methodology", async () => {
    const env = makeEnv({ store: crashAfter("compute") });
    await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/injected/);
    const key = { feed_id: "example-equity", as_of: "2027-01-01T00:00:00Z", revision: 1 };
    const before = must(must(await env.store.loadSnapshot(key)).compute).methodology_sha256;
    const other = {
      ...env.ctx,
      methodology: { ...env.ctx.methodology, name: "example-equity-0.2" },
    };
    const result = await runSnapshot(other, "2027-01-01T00:00:00Z");
    expect(result.status).toBe("published");
    const after = must(must(await env.store.loadSnapshot(key)).compute).methodology_sha256;
    expect(after).not.toBe(before);
    expect(after).toBe(methodologyHash(other.methodology));
  });

  it("refuses to resume a decided snapshot under a different methodology", async () => {
    const env = makeEnv({ store: crashAfter("decide") });
    await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/injected/);
    const other = {
      ...env.ctx,
      methodology: { ...env.ctx.methodology, name: "example-equity-0.2" },
    };
    await expect(runSnapshot(other, "2027-01-01T00:00:00Z")).rejects.toThrow(
      /decided under methodology/,
    );
    // The methodology it was decided under finishes it.
    expect((await runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).status).toBe("published");
  });

  it("records the signing key at anchor and refuses to resume under a different key", async () => {
    const env = makeEnv({ store: crashAfter("anchor") });
    await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/injected crash/);
    const key = { feed_id: "example-equity", as_of: "2027-01-01T00:00:00Z", revision: 1 };
    const anchored = must(await env.store.loadSnapshot(key));
    expect(must(anchored.anchor).signing_key_id).toBe("test-key-1");
    expect(must(env.ledger.declarations[0]).args.signing_key_id).toBe("test-key-1");

    const rotated = {
      ...env.ctx,
      adapters: {
        ...env.ctx.adapters,
        signer: ed25519SeedSigner("test-key-2", new Uint8Array(32).fill(9)),
      },
    };
    await expect(runSnapshot(rotated, "2027-01-01T00:00:00Z")).rejects.toThrow(
      /anchored under signing key test-key-1/,
    );
    expect(must(await env.store.loadSnapshot(key)).sign).toBeUndefined();

    // The original key finishes it; the archive names the anchored key.
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    expect(r.status).toBe("published");
    expect(env.ledger.declarations).toHaveLength(1);
    for (const item of must(r.state.sign).items) expect(item.signature?.key_id).toBe("test-key-1");
    const archived = JSON.parse(
      must(env.archive.text(archiveSnapshotKey(r.key))),
    ) as ArchiveSnapshot;
    expect(archived.signing_key_id).toBe("test-key-1");

    // Once signed, a later key no longer matters to the finished snapshot.
    const again = await runSnapshot(rotated, "2027-01-01T00:00:00Z");
    expect(again.state).toEqual(r.state);
  });
});

describe("400-day replay", () => {
  it("changes a quarterly metric only on quarter-start snapshots", async () => {
    const env = makeEnv();
    const end = addDays(FEED_START, 399);
    env.clock.set(at(end, "00:31:00"));
    const results = await runThrough(env.ctx, end);
    expect(results).toHaveLength(400);
    expect(env.ledger.declarations).toHaveLength(400);

    let prevValuation: CadfItem | undefined;
    let prevIssuers: CadfItem | undefined;
    let valuationChanges = 0;
    let issuerChanges = 0;
    for (const r of results) {
      const asOf = r.key.as_of;
      const items = must(r.state.sign).items;
      const v = byMetric(items, "equity-aggregate/valuation_usd");
      if (!prevValuation) {
        // The first snapshot releases the quarter that is already due.
        expect(v?.release.value_as_of).toBe("2026-04-01T00:00:00Z");
        prevValuation = v;
      } else {
        expect(v).toBeDefined();
        const changed =
          must(v).value !== prevValuation.value ||
          must(v).release.value_as_of !== prevValuation.release.value_as_of;
        if (changed) {
          expect(isQuarterStart(asOf)).toBe(true);
          valuationChanges++;
        }
        if (isQuarterStart(asOf)) expect(must(v).release.value_as_of).toBe(asOf);
        else
          expect(must(v).release).toMatchObject({
            value_as_of: prevValuation.release.value_as_of,
            released_at: prevValuation.release.released_at,
          });
        expect(BigInt(must(must(v).value)) >= BigInt(must(prevValuation.value))).toBe(true);
        prevValuation = v;
      }
      const iss = must(byMetric(items, "example.com/issuers_count"));
      if (prevIssuers && iss.value !== prevIssuers.value) issuerChanges++;
      prevIssuers = iss;
    }
    // The quarter starts inside the window: July, October, January, April and July.
    expect(valuationChanges).toBe(5);
    expect(issuerChanges).toBeGreaterThan(100);
  }, 60_000);

  it("a late run publishes each missed day with its own as_of", async () => {
    const env = makeEnv();
    env.clock.set("2026-06-10T09:00:00Z");
    await runThrough(env.ctx, "2026-06-04T00:00:00Z");
    env.clock.set("2026-06-12T09:00:00Z");
    const late = await runThrough(env.ctx, "2026-06-10T00:00:00Z");
    expect(late.map((r) => r.key.as_of)).toEqual([
      "2026-06-05T00:00:00Z",
      "2026-06-06T00:00:00Z",
      "2026-06-07T00:00:00Z",
      "2026-06-08T00:00:00Z",
      "2026-06-09T00:00:00Z",
      "2026-06-10T00:00:00Z",
    ]);
    for (const r of late) {
      expect(must(must(r.state.sign).items[0]).as_of).toBe(r.key.as_of);
      expect(must(r.state.anchor).record_time).toBe("2026-06-12T09:00:00Z");
    }
  });
});

describe("corrections", () => {
  it("publishes a new revision that supersedes, with :rN ids and replaces", async () => {
    const env = makeEnv();
    const r1 = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.overrides.set("example.com/issuers_count@2027-01-01T00:00:00Z", "999");
    env.clock.set("2027-01-01T10:00:00Z");
    const r2 = await runCorrection(env.ctx, "2027-01-01T00:00:00Z", ["example.com/issuers_count"]);
    expect(r2.key.revision).toBe(2);
    expect(r2.state.supersedes).toBe(must(r1.state.anchor).contract_id);
    const items = must(r2.state.sign).items;
    expect(items).toHaveLength(1);
    expect(must(items[0]).item_id).toBe(
      "example-equity:example.com/issuers_count:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z:r2",
    );
    expect(must(items[0]).replaces).toBe(
      "example-equity:example.com/issuers_count:registry-scoped/example%3Aall-registers:all:2027-01-01T00:00:00Z",
    );
    expect(must(items[0]).value).toBe("999");
    await checkServed(env, items, must(r2.state.commit).root);
    expect(env.ledger.declarations).toHaveLength(2);
    expect(must(env.ledger.declarations[1]).commandId).toBe(
      "cadf-example-equity-2027-01-01T00:00:00Z-r2",
    );
    expect(must(env.ledger.declarations[1]).args.supersedes).toBe(
      must(r1.state.anchor).contract_id,
    );

    // The archive keeps both revisions.
    const snaps = [1, 2].map(
      (rev) =>
        JSON.parse(
          must(env.archive.text(archiveSnapshotKey({ ...r1.key, revision: rev }))),
        ) as ArchiveSnapshot,
    );
    const doc: ArchiveDocument = {
      spec_version: "0.6",
      feed_id: "example-equity",
      as_of: "2027-01-01T00:00:00Z",
      snapshots: snaps,
    };
    expect(validateDocument("archive", doc)).toEqual([]);

    // The next day's rules read the corrected release.
    const prev = await env.store.loadPreviousRelease(
      "example-equity",
      `example.com/issuers_count:${EXAMPLE_ASSET}`,
      "2027-01-02T00:00:00Z",
    );
    expect(prev?.published_value).toBe("999");
  });

  it("refuses to correct a series the rule leaves absent (frozen before its first release)", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.advance(1_000);
    await expect(
      runCorrection(env.ctx, "2027-01-01T00:00:00Z", ["example.com/transactions_count"]),
    ).rejects.toThrow(/frozen/);
    // The refusal leaves no unfinished revision behind, so a later valid
    // correction of that date is not blocked.
    expect(
      await env.store.loadSnapshot({
        feed_id: "example-equity",
        as_of: "2027-01-01T00:00:00Z",
        revision: 2,
      }),
    ).toBeNull();
    const ok = await runCorrection(env.ctx, "2027-01-01T00:00:00Z", ["example.com/issuers_count"]);
    expect(ok.key.revision).toBe(2);
  });

  it("refuses to resume an unfinished correction with a different series list", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.advance(1_000);
    const ledger = env.ctx.adapters.ledger;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: async () => {
        throw new Error("ledger down");
      },
    });
    await expect(
      runCorrection(env.ctx, "2027-01-01T00:00:00Z", ["example.com/issuers_count"]),
    ).rejects.toThrow(/ledger down/);
    env.ctx.adapters.ledger = ledger;
    await expect(
      runCorrection(env.ctx, "2027-01-01T00:00:00Z", ["example.com/registers_count"]),
    ).rejects.toThrow(/unfinished correction/);
    const resumed = await runCorrection(env.ctx, "2027-01-01T00:00:00Z", [
      "example.com/issuers_count",
    ]);
    expect(resumed.status).toBe("published");
    expect(resumed.key.revision).toBe(2);
  });

  it("computes again when resuming a correction refused at its decide step", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.advance(1_000);
    const key = { feed_id: "example-equity", as_of: "2027-01-01T00:00:00Z", revision: 2 };
    // The decide step fails after compute is saved (as when the rule refuses it).
    env.overrides.set("example.com/issuers_count@2027-01-01T00:00:00Z", "999");
    let refuse = true;
    const store = env.ctx.adapters.store;
    env.ctx.adapters.store = {
      openSnapshot: (k, s) => store.openSnapshot(k, s),
      loadSnapshot: (k) => store.loadSnapshot(k),
      listSnapshots: (f, from, through) => store.listSnapshots(f, from, through),
      discardCompute: (k) => store.discardCompute(k),
      latestDecided: (f) => store.latestDecided(f),
      saveStep: (k, s, o) => store.saveStep(k, s, o),
      ...logMethodsOf(store),
      latestWithdrawal: (f, m, d) => store.latestWithdrawal(f, m, d),
      async loadPreviousRelease(f, m, d) {
        if (refuse && d === "2027-01-01T00:00:00Z") throw new Error("refused at decide");
        return store.loadPreviousRelease(f, m, d);
      },
    };
    await expect(
      runCorrection(env.ctx, "2027-01-01T00:00:00Z", ["example.com/issuers_count"]),
    ).rejects.toThrow(/refused at decide/);
    const stuck = must(await env.store.loadSnapshot(key));
    expect(stuck.decide).toBeUndefined();
    const stale = must(stuck.compute).values.find(
      (v) => v.metric_key === `example.com/issuers_count:${EXAMPLE_ASSET}`,
    );
    expect(stale?.value).toBe("999");

    // The source is fixed; the resume reads it again instead of the refused values.
    refuse = false;
    env.overrides.set("example.com/issuers_count@2027-01-01T00:00:00Z", "1000");
    const resumed = await runCorrection(env.ctx, "2027-01-01T00:00:00Z", [
      "example.com/issuers_count",
    ]);
    expect(resumed.status).toBe("published");
    expect(resumed.key.revision).toBe(2);
    expect(must(must(resumed.state.sign).items[0]).value).toBe("1000");
    expect(env.ledger.declarations).toHaveLength(2);
  });

  it("keeps the compute step of a decided snapshot", async () => {
    const env = makeEnv();
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    await expect(env.store.discardCompute(r.key)).rejects.toThrow(/decided/);
    expect(must(await env.store.loadSnapshot(r.key)).compute).toEqual(r.state.compute);
  });
});

describe("pre-quarter preview", () => {
  it("says what the next quarter start would release, held-out contributors included", async () => {
    const env = makeEnv({ arrival: { from: "2027-02-02T00:00:00Z", disclosure: null } });
    env.clock.set("2027-03-25T00:31:00Z");
    await runThrough(env.ctx, "2027-03-25T00:00:00Z");
    const previews = await previewNextReleases(env.ctx, "2027-03-25T00:00:00Z");
    const v = must(
      previews.find((p) => p.metricKey === `equity-aggregate/valuation_usd:${EXAMPLE_ASSET}`),
    );
    expect(v.releaseAt).toBe("2027-04-01T00:00:00Z");
    expect(v.decision.action).toBe("release");
    expect(v.decision.held_out).toEqual([
      { contributor_id: "co-big", rule: "large_change_holdout" },
    ]);
    // Marking it public in time lets it count at the quarter start.
    const env2 = makeEnv({ arrival: { from: "2027-02-02T00:00:00Z", disclosure: "public" } });
    env2.clock.set("2027-03-25T00:31:00Z");
    await runThrough(env2.ctx, "2027-03-25T00:00:00Z");
    const v2 = must(
      (await previewNextReleases(env2.ctx, "2027-03-25T00:00:00Z")).find(
        (p) => p.metricKey === `equity-aggregate/valuation_usd:${EXAMPLE_ASSET}`,
      ),
    );
    expect(v2.decision.held_out).toBeUndefined();
    expect(BigInt(must(v2.decision.published_value))).toBeGreaterThan(
      BigInt(must(v.decision.published_value)),
    );
    // The preview saved nothing for the release date.
    expect(
      await env.store.loadSnapshot({
        feed_id: "example-equity",
        as_of: "2027-04-01T00:00:00Z",
        revision: 1,
      }),
    ).toBeNull();
  }, 60_000);
});

describe("frozen metrics", () => {
  const LEDGER = "example.com/transactions_count";
  const CAP_TABLES = "example.com/registers_count";
  const VALUATION = "equity-aggregate/valuation_usd";

  function withRule(m: Methodology, key: string, freeze: boolean, name: string): Methodology {
    return {
      ...m,
      name,
      metrics: m.metrics.map((x) => (x.key === key ? { ...x, rule: { ...x.rule, freeze } } : x)),
    };
  }

  function failing(env: Env, sourceKey: string): string[] {
    const calls: string[] = [];
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      [sourceKey]: {
        kinds: env.ctx.adapters.sources[sourceKey]?.kinds ?? [],
        compute: async (request) => {
          calls.push(request.metric_key);
          throw new Error("source unavailable");
        },
      },
    };
    return calls;
  }

  /** What the engine decides for a frozen metric with no true value. */
  async function engineFrozen(env: Env, asOf: string, series: string) {
    const metric = must(env.ctx.methodology.metrics.find((x) => x.key === series));
    return decideMetric({
      metric,
      frozen: true,
      asOf: asOf,
      value: null,
      thresholdByValue: null,
      previous: await env.store.loadPreviousRelease(
        "example-equity",
        `${series}:${EXAMPLE_ASSET}`,
        asOf,
      ),
      releasedAt: "2027-01-01T00:31:00Z",
    });
  }

  it("a frozen metric whose source throws does not block a snapshot (never released)", async () => {
    const env = makeEnv();
    const calls = failing(env, "example.transactions");
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    expect(r.status).toBe("published");
    expect(calls).toEqual([]);
    expect(byMetric(must(r.state.sign).items, LEDGER)).toBeUndefined();
    const decision = must(
      must(r.state.decide).decisions.find((d) => d.metric_key === `${LEDGER}:${EXAMPLE_ASSET}`),
    );
    const expected = await engineFrozen(env, "2027-01-01T00:00:00Z", LEDGER);
    expect(decision).toEqual(expected.decision);
    expect(decision.outcomes).toEqual(["frozen", "absent"]);
  });

  it("a frozen metric whose source throws is held at its last release, as the engine holds it", async () => {
    const base = parseMethodology(methodologyText);
    const env = makeEnv({ methodology: withRule(base, LEDGER, false, "ledger-unfrozen") });
    const first = await runSnapshot(env.ctx, "2026-12-31T00:00:00Z");
    const released = must(byMetric(must(first.state.sign).items, LEDGER));

    env.ctx.methodology = withRule(base, LEDGER, true, "ledger-frozen");
    const calls = failing(env, "example.transactions");
    const expected = await engineFrozen(env, "2027-01-01T00:00:00Z", LEDGER);
    const r = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    expect(r.status).toBe("published");
    expect(calls).toEqual([]);
    const decision = must(
      must(r.state.decide).decisions.find((d) => d.metric_key === `${LEDGER}:${EXAMPLE_ASSET}`),
    );
    expect(decision).toEqual(expected.decision);
    expect(decision.outcomes).toEqual(["frozen"]);
    const item = must(byMetric(must(r.state.sign).items, LEDGER));
    expect(item.value).toBe(released.value);
    expect(item.release).toEqual(expected.release);
    expect(item.release.value_as_of).toBe(released.release.value_as_of);
    expect(item.release).not.toHaveProperty("next_release_not_before");
    expect(item.privacy?.suppression).toBe(expected.suppression);
    await checkServed(env, must(r.state.sign).items, must(r.state.commit).root);
  });

  it("still computes a frozen metric that an unfrozen metric reads as threshold_by", async () => {
    const base = parseMethodology(methodologyText);
    const open = makeEnv();
    const frozen = makeEnv({ methodology: withRule(base, CAP_TABLES, true, "cap-frozen") });
    const a = await runSnapshot(open.ctx, "2027-01-01T00:00:00Z");
    const b = await runSnapshot(frozen.ctx, "2027-01-01T00:00:00Z");
    const value = (s: typeof a) =>
      must(s.state.compute).values.find((v) => v.metric_key === `${CAP_TABLES}:${EXAMPLE_ASSET}`);
    expect(value(b)).toEqual(value(a));
    const valuation = (s: typeof a) =>
      must(s.state.decide).decisions.find((d) => d.metric_key === `${VALUATION}:${EXAMPLE_ASSET}`);
    expect(valuation(b)).toEqual(valuation(a));
    // A failing source for it still blocks: the unfrozen metric's decision needs it.
    const blocked = makeEnv({ methodology: withRule(base, CAP_TABLES, true, "cap-frozen") });
    failing(blocked, "example.registers");
    await expect(runSnapshot(blocked.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(
      /source unavailable/,
    );
  });
});

describe("corrections at an assigned revision", () => {
  const SERIES = ["example.com/issuers_count"];

  it("returns the assigned revision once it is published instead of opening another", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.advance(1_000);
    const revision = await nextCorrectionRevision(env.ctx, "2027-01-01T00:00:00Z");
    expect(revision).toBe(2);
    env.overrides.set("example.com/issuers_count@2027-01-01T00:00:00Z", "999");
    const first = await runCorrection(env.ctx, "2027-01-01T00:00:00Z", SERIES, { revision });
    const again = await runCorrection(env.ctx, "2027-01-01T00:00:00Z", SERIES, { revision });
    expect(again.key.revision).toBe(2);
    expect(again.status).toBe("exists");
    expect(again.state.publish).toEqual(first.state.publish);
    expect(env.ledger.declarations).toHaveLength(2);
    expect(
      await env.store.loadSnapshot({
        feed_id: "example-equity",
        as_of: "2027-01-01T00:00:00Z",
        revision: 3,
      }),
    ).toBeNull();
    // A different series list is still refused for the finished revision.
    await expect(
      runCorrection(env.ctx, "2027-01-01T00:00:00Z", ["example.com/registers_count"], { revision }),
    ).rejects.toThrow(/correction of example.com\/issuers_count/);
    // Without a revision, a new request corrects the date again.
    expect(await nextCorrectionRevision(env.ctx, "2027-01-01T00:00:00Z")).toBe(3);
  });

  it("refuses a revision that is neither the latest nor the next", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    await expect(
      runCorrection(env.ctx, "2027-01-01T00:00:00Z", SERIES, { revision: 3 }),
    ).rejects.toThrow(/not the correction to run/);
    await expect(
      runCorrection(env.ctx, "2027-01-01T00:00:00Z", SERIES, { revision: 1 }),
    ).rejects.toThrow(/2 or more/);
    expect(env.ledger.declarations).toHaveLength(1);
  });
});

describe("corrections the rule holds", () => {
  const ONBOARDED = "example.com/issuers_count";
  const HOLDERS = "equity-aggregate/holders_count";
  const VALUATION = "equity-aggregate/valuation_usd";
  const revision2 = { feed_id: "example-equity", as_of: "2027-01-02T00:00:00Z", revision: 2 };

  it("refuses to correct a frozen series and opens no revision", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.set("2027-01-02T00:31:00Z");
    await runSnapshot(env.ctx, "2027-01-02T00:00:00Z");
    env.clock.advance(1_000);
    const frozen = { ...env.ctx, methodology: { ...env.ctx.methodology, name: "frozen" } };
    frozen.methodology.metrics = frozen.methodology.metrics.map((m) =>
      m.key === ONBOARDED ? { ...m, rule: { ...m.rule, freeze: true } } : m,
    );
    await expect(runCorrection(frozen, "2027-01-02T00:00:00Z", [ONBOARDED])).rejects.toThrow(
      /is frozen/,
    );
    expect(await env.store.loadSnapshot(revision2)).toBeNull();
    expect(env.ledger.declarations).toHaveLength(2);
  });

  it("refuses to correct a held item", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.set("2027-01-02T00:31:00Z");
    await runSnapshot(env.ctx, "2027-01-02T00:00:00Z");
    env.clock.advance(1_000);
    await expect(runCorrection(env.ctx, "2027-01-02T00:00:00Z", [HOLDERS])).rejects.toThrow(
      /repeats an earlier release, and no newer value was due then; correct the snapshot that released it/,
    );
    expect(await env.store.loadSnapshot(revision2)).toBeNull();
  });

  it("refuses at decide a correction the rule holds for its computed inputs", async () => {
    const env = makeEnv();
    const r1 = await runSnapshot(env.ctx, "2027-01-01T00:00:00Z");
    env.clock.advance(1_000);
    // The source now returns no contributors: the rule holds the previous value.
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      "example.valuations": fixtureSource(() => "1"),
    };
    await expect(runCorrection(env.ctx, "2027-01-01T00:00:00Z", [VALUATION])).rejects.toThrow(
      /the rule holds it/,
    );
    const key = { ...r1.key, revision: 2 };
    expect(must(await env.store.loadSnapshot(key)).decide).toBeUndefined();
    expect(env.ledger.declarations).toHaveLength(1);
  });
});

describe("overlapping runs", () => {
  it("refuses to finish a snapshot decided under another methodology than its compute", async () => {
    const env = makeEnv();
    const m1 = { ...env.ctx.methodology, name: "example-equity-0.2" };
    // While this run decides, another run (a new deploy) recomputes the
    // snapshot under m1; then this run dies.
    env.ctx.adapters.store = {
      openSnapshot: (k, s) => env.store.openSnapshot(k, s),
      loadSnapshot: (k) => env.store.loadSnapshot(k),
      loadPreviousRelease: (f, m, d) => env.store.loadPreviousRelease(f, m, d),
      latestWithdrawal: (f, m, d) => env.store.latestWithdrawal(f, m, d),
      listSnapshots: (f, a, b) => env.store.listSnapshots(f, a, b),
      discardCompute: (k) => env.store.discardCompute(k),
      latestDecided: (f) => env.store.latestDecided(f),
      ...logMethodsOf(env.store),
      async saveStep(k, s, o) {
        if (s === "decide") {
          const compute = must(must(await env.store.loadSnapshot(k)).compute);
          await env.store.discardCompute(k);
          await env.store.saveStep(k, "compute", {
            ...compute,
            methodology_sha256: methodologyHash(m1),
          });
        }
        await env.store.saveStep(k, s, o);
        if (s === "decide") throw new Error("injected crash after decide");
      },
    };
    await expect(runSnapshot(env.ctx, "2027-01-01T00:00:00Z")).rejects.toThrow(/injected crash/);
    env.ctx.adapters.store = env.store;
    await expect(
      runSnapshot({ ...env.ctx, methodology: m1 }, "2027-01-01T00:00:00Z"),
    ).rejects.toThrow(/runs of one feed overlapped/);
    expect(env.ledger.declarations).toHaveLength(0);
  });
});

describe("runThrough", () => {
  it("reads a few snapshots however many are published", async () => {
    const env = makeEnv();
    env.clock.set("2026-08-01T00:31:00Z");
    await runThrough(env.ctx, "2026-07-30T00:00:00Z");
    let reads = 0;
    const load = env.store.loadSnapshot.bind(env.store);
    env.store.loadSnapshot = (k) => {
      reads++;
      return load(k);
    };
    expect(await runThrough(env.ctx, "2026-08-01T00:00:00Z")).toHaveLength(2);
    expect(reads).toBeLessThan(20);
  });
});
