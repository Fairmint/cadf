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
import { addDays, daysBetween, decideMetric, isQuarterEnd } from "../src/rules/index.js";
import { validateDocument } from "../src/validate/index.js";
import { ledgerWith, logMethodsOf } from "./helpers/delegate.js";

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

const methodologyText = readFileSync(
  new URL("../spec/examples/methodology.json", import.meta.url),
  "utf8",
);

const FEED_START = "2026-06-01";
const day = (date: string) => daysBetween(FEED_START, date);

/** Fixture companies: slow growth, and a large arrival on a given day. */
function companies(
  date: string,
  arrival?: { from: string; disclosure: Contribution["disclosure"] },
): Contribution[] {
  const d = Math.max(0, day(date));
  const cs: Contribution[] = Array.from({ length: 12 }, (_, i) => ({
    contributor_id: `co-${i}`,
    value: String(20_000_000 + i * 3_000_000 + d * 150_000 * (1 + (i % 3))),
    disclosure: null,
  }));
  if (arrival && date >= arrival.from) {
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
      (key, date) =>
        overrides.get(`${key}@${date}`) ?? String(base + Math.floor(day(date) * perDay)),
    );
  const ctx: PublisherContext = {
    methodology,
    config: {
      network: "devnet",
      mode: "root",
      padToTreeSize: 8,
      methodologyUrl: (name) => `https://feed.example.test/methodology/${name}`,
      observers: [],
      feedStart: FEED_START,
      ...opts.config,
    },
    adapters: {
      sources: {
        "example.issuers": count(40, 0.5),
        "example.registers": count(30, 0.4),
        dated_list: datedListSource,
        "example.valuations": fixtureSource((_k, date) => {
          const contributions = companies(date, opts.arrival);
          return {
            value: String(contributions.reduce((s, c) => s + BigInt(c.value), 0n)),
            contributions,
          };
        }),
        "example.holders": count(12_000, 37),
        "example.share_issuances": dailySumSource(
          (key, date) => overrides.get(`${key}@${date}`) ?? String(1_000 + 10 * day(date)),
        ),
        "example.ledger_activity": dailySumSource(() => "3"),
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
    Object.assign(signer, { sign: async () => new Uint8Array(64) });
    const error = await runSnapshot(env.ctx, "2026-12-31").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignatureInvalidError);
    expect(error).not.toBeInstanceOf(PublisherError);
    expect(errorContext(error)).toMatchObject({ code: "signature_invalid", step: "sign" });
    const saved = await env.store.loadSnapshot({
      feed_id: "example-equity",
      date: "2026-12-31",
      revision: 1,
    });
    expect(saved?.anchor).toBeDefined();
    expect(saved?.sign).toBeUndefined();
    // With the signer repaired, the same snapshot is signed and published, anchored once.
    Object.assign(signer, { sign: good });
    const r = await runSnapshot(env.ctx, "2026-12-31");
    expect(r.status).toBe("published");
    expect(r.state.anchor).toEqual(saved?.anchor);
  });

  it("signs with a signer that may not read its public key", async () => {
    const env = makeEnv();
    Object.assign(env.ctx.adapters.signer, {
      publicKey: () => Promise.reject(new Error("access denied")),
    });
    expect((await runSnapshot(env.ctx, "2026-12-31")).status).toBe("published");
  });

  it("runs the seven steps and produces a valid, anchored, signed snapshot", async () => {
    const env = makeEnv();
    const r = await runSnapshot(env.ctx, "2026-12-31");
    expect(r.status).toBe("published");
    for (const step of STEPS) expect(r.state[step]).toBeDefined();

    const items = must(r.state.sign).items;
    expect(items.map((i) => i.metric).sort()).toEqual([
      "equity/holders_count",
      "equity/shares_issued",
      "equity/valuation_usd",
      "example.com/cap_tables_count",
      "example.com/companies_onboarded_count",
      "example.com/tokenized_securities_count",
    ]);
    // The flow's first release covers its series start, the snapshot's day.
    const issued = must(byMetric(items, "equity/shares_issued"));
    expect(issued.period_start).toBe("2026-12-31T00:00:00Z");
    expect(issued.period_end).toBe("2027-01-01T00:00:00Z");
    expect(issued.release.value_as_of).toBe("2026-12-31");
    expect(byMetric(items, "equity/holders_count")?.period_start).toBeUndefined();
    // The frozen extension metric is never published, and its source is not called.
    expect(
      must(r.state.compute).values.some(
        (v) => v.metric_key === "example.com/ledger_transactions_submitted",
      ),
    ).toBe(false);
    expect(must(r.state.commit).tree_size).toBe(8);
    await checkServed(env, items, must(r.state.commit).root);

    const valuation = must(byMetric(items, "equity/valuation_usd"));
    expect(valuation.item_id).toBe("example-equity:equity/valuation_usd:all:2026-12-31");
    expect(valuation.as_of).toBe("2026-12-31T23:59:59Z");
    expect(valuation.release).toEqual({
      schedule: "quarter_start",
      value_as_of: "2026-12-31",
      released_at: "2027-01-01T00:31:00Z",
      next_release_not_before: "2027-04-01",
    });
    expect(valuation.privacy.suppression).toBe(
      "quarter_start; round_down-100000000; never_decrease; large_change_holdout; max_share-0.3",
    );
    expect(BigInt(valuation.value) % 100_000_000n).toBe(0n);
    expect(must(byMetric(items, "example.com/tokenized_securities_count")).value).toBe("1");

    // One declaration with the deterministic command id and the snapshot's root.
    expect(env.ledger.declarations).toHaveLength(1);
    const decl = must(env.ledger.declarations[0]);
    expect(decl.commandId).toBe("cadf-example-equity-2026-12-31-r1");
    expect(decl.args.merkle_root).toBe(must(r.state.commit).root);
    expect(decl.args.methodology_sha256).toBe(methodologyHash(env.ctx.methodology));
    expect(decl.args.items).toEqual([]);
    expect(decl.args.supersedes).toBeNull();

    // Archive: methodology byte for byte as hashed, and a schema-valid archive entry.
    const mText = must(env.archive.text(archiveMethodologyKey(env.ctx.methodology)));
    expect(sha256Hex(utf8(mText))).toBe(methodologyHash(env.ctx.methodology));
    const snap = JSON.parse(must(env.archive.text(archiveSnapshotKey(r.key)))) as ArchiveSnapshot;
    const doc: ArchiveDocument = {
      spec_version: "0.3",
      feed_id: "example-equity",
      date: "2026-12-31",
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
    const env = makeEnv({ config: { mode: "full", padToTreeSize: 0 } });
    const r = await runSnapshot(env.ctx, "2026-12-31");
    const entries = must(env.ledger.declarations[0]).args.items;
    expect(entries).toHaveLength(must(r.state.commit).tree_size);
    for (const [i, leaf] of must(r.state.commit).leaves.entries()) {
      expect(entries[i]).toBe(`${leaf.salt}:${leaf.hashed_text}`);
    }
    await checkServed(env, must(r.state.sign).items, must(r.state.commit).root);
  });

  it("holds a quarter_start metric on the next day and releases daily metrics", async () => {
    const env = makeEnv();
    const first = await runSnapshot(env.ctx, "2026-12-31");
    env.clock.set("2027-01-02T00:31:00Z");
    const next = await runSnapshot(env.ctx, "2027-01-01");
    const v0 = must(byMetric(must(first.state.sign).items, "equity/valuation_usd"));
    const v1 = must(byMetric(must(next.state.sign).items, "equity/valuation_usd"));
    expect(v1.value).toBe(v0.value);
    expect(v1.release.value_as_of).toBe(v0.release.value_as_of);
    expect(v1.release.released_at).toBe(v0.release.released_at);
    expect(v1.release.next_release_not_before).toBe("2027-04-01");
    expect(v1.item_id).toBe("example-equity:equity/valuation_usd:all:2027-01-01");
    const i1 = must(byMetric(must(next.state.sign).items, "example.com/companies_onboarded_count"));
    expect(i1.release.value_as_of).toBe("2027-01-01");
    expect(i1.release.released_at).toBe("2027-01-02T00:31:00Z");
  });

  it("skips a day on which no metric has been released (empty snapshot)", async () => {
    const m = parseMethodology(methodologyText);
    const only = {
      ...m,
      name: "quarterly-only",
      // The daily metric that selects the holdout's step is not in this file.
      metrics: m.metrics
        .filter((x) => x.rule.schedule === "quarter_start")
        .map((x) => ({ ...x, rule: { ...x.rule, large_change_holdout: null } })),
    };
    const env = makeEnv({ methodology: only });
    const r = await runSnapshot(env.ctx, "2026-11-15");
    expect(r.status).toBe("empty");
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
      loadMetricValue: (f, m, d) => inner.loadMetricValue(f, m, d),
      discardCompute: (k) => inner.discardCompute(k),
      latestDecidedDate: (f) => inner.latestDecidedDate(f),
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
      await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/injected crash/);
      env.clock.advance(3_600_000);
      const r = await runSnapshot(env.ctx, "2026-12-31");
      expect(r.status).toBe("published");
      expect(env.ledger.declarations).toHaveLength(1);
      await checkServed(env, must(r.state.sign).items, must(r.state.commit).root);
      // A third run changes nothing.
      const again = await runSnapshot(env.ctx, "2026-12-31");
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
      await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/injected crash/);
      const saved = must(env.store.list(env.ctx.methodology.feed_id)[0]?.sign).items;
      expect(saved[0]?.signature?.alg).toBe("ml-dsa-65");

      const r = await runSnapshot(env.ctx, "2026-12-31");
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
    await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/injected timeout/);
    const r = await runSnapshot(env.ctx, "2026-12-31");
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
    await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/reply was lost/);

    env.ctx.adapters.archive = env.archive;
    env.ctx.config.methodologyUrl = (name) => `https://moved.example.test/methodology/${name}`;
    const { state } = await runSnapshot(env.ctx, "2026-12-31");
    const archived = JSON.parse(must(env.archive.text(archiveSnapshotKey(state.key))));
    expect(archived.methodology_url).toBe(must(state.sign?.items[0]).evidence.methodology);
  });

  it("never lets a resumed run change a saved step", async () => {
    const env = makeEnv();
    const r = await runSnapshot(env.ctx, "2026-12-31");
    const changed = { ...must(r.state.publish), published_at: "2030-01-01T00:00:00Z" };
    await expect(env.store.saveStep(r.key, "publish", changed)).rejects.toThrow(StepConflictError);
  });

  it("recomputes a snapshot computed but not decided under an earlier methodology", async () => {
    const env = makeEnv({ store: crashAfter("compute") });
    await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/injected/);
    const key = { feed_id: "example-equity", date: "2026-12-31", revision: 1 };
    const before = must(must(await env.store.loadSnapshot(key)).compute).methodology_sha256;
    const other = {
      ...env.ctx,
      methodology: { ...env.ctx.methodology, name: "example-equity-0.2" },
    };
    const result = await runSnapshot(other, "2026-12-31");
    expect(result.status).toBe("published");
    const after = must(must(await env.store.loadSnapshot(key)).compute).methodology_sha256;
    expect(after).not.toBe(before);
    expect(after).toBe(methodologyHash(other.methodology));
  });

  it("refuses to resume a decided snapshot under a different methodology", async () => {
    const env = makeEnv({ store: crashAfter("decide") });
    await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/injected/);
    const other = {
      ...env.ctx,
      methodology: { ...env.ctx.methodology, name: "example-equity-0.2" },
    };
    await expect(runSnapshot(other, "2026-12-31")).rejects.toThrow(/decided under methodology/);
    // The methodology it was decided under finishes it.
    expect((await runSnapshot(env.ctx, "2026-12-31")).status).toBe("published");
  });

  it("records the signing key at anchor and refuses to resume under a different key", async () => {
    const env = makeEnv({ store: crashAfter("anchor") });
    await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/injected crash/);
    const key = { feed_id: "example-equity", date: "2026-12-31", revision: 1 };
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
    await expect(runSnapshot(rotated, "2026-12-31")).rejects.toThrow(
      /anchored under signing key test-key-1/,
    );
    expect(must(await env.store.loadSnapshot(key)).sign).toBeUndefined();

    // The original key finishes it; the archive names the anchored key.
    const r = await runSnapshot(env.ctx, "2026-12-31");
    expect(r.status).toBe("published");
    expect(env.ledger.declarations).toHaveLength(1);
    for (const item of must(r.state.sign).items) expect(item.signature?.key_id).toBe("test-key-1");
    const archived = JSON.parse(
      must(env.archive.text(archiveSnapshotKey(r.key))),
    ) as ArchiveSnapshot;
    expect(archived.signing_key_id).toBe("test-key-1");

    // Once signed, a later key no longer matters to the finished snapshot.
    const again = await runSnapshot(rotated, "2026-12-31");
    expect(again.state).toEqual(r.state);
  });
});

describe("400-day replay", () => {
  it("changes a quarter_start metric only on quarter-start snapshots", async () => {
    const env = makeEnv();
    const end = addDays(FEED_START, 399);
    env.clock.set(`${addDays(end, 1)}T00:31:00Z`);
    const results = await runThrough(env.ctx, end);
    expect(results).toHaveLength(400);
    expect(env.ledger.declarations).toHaveLength(400);

    let prevValuation: CadfItem | undefined;
    let prevIssuers: CadfItem | undefined;
    let valuationChanges = 0;
    let issuerChanges = 0;
    for (const r of results) {
      const date = r.key.date;
      const items = must(r.state.sign).items;
      const v = byMetric(items, "equity/valuation_usd");
      if (!prevValuation) {
        // Absent until its first release, which is the first quarter end.
        if (!v) {
          expect(isQuarterEnd(date)).toBe(false);
        } else {
          expect(date).toBe("2026-06-30");
          prevValuation = v;
        }
      } else {
        expect(v).toBeDefined();
        const changed =
          must(v).value !== prevValuation.value ||
          must(v).release.value_as_of !== prevValuation.release.value_as_of;
        if (changed) {
          expect(isQuarterEnd(date)).toBe(true);
          valuationChanges++;
        }
        if (isQuarterEnd(date)) expect(must(v).release.value_as_of).toBe(date);
        else
          expect(must(v).release).toMatchObject({
            value_as_of: prevValuation.release.value_as_of,
            released_at: prevValuation.release.released_at,
          });
        expect(BigInt(must(v).value) >= BigInt(prevValuation.value)).toBe(true);
        prevValuation = v;
      }
      const iss = must(byMetric(items, "example.com/companies_onboarded_count"));
      if (prevIssuers && iss.value !== prevIssuers.value) issuerChanges++;
      prevIssuers = iss;
    }
    // Quarter ends inside the window after the first: 30 Sep, 31 Dec, 31 Mar, 30 Jun.
    expect(valuationChanges).toBe(4);
    expect(issuerChanges).toBeGreaterThan(100);
  }, 60_000);

  it("a late run publishes each missed day with its own as_of", async () => {
    const env = makeEnv();
    env.clock.set("2026-06-10T09:00:00Z");
    await runThrough(env.ctx, "2026-06-03");
    env.clock.set("2026-06-12T09:00:00Z");
    const late = await runThrough(env.ctx, "2026-06-09");
    expect(late.map((r) => r.key.date)).toEqual([
      "2026-06-04",
      "2026-06-05",
      "2026-06-06",
      "2026-06-07",
      "2026-06-08",
      "2026-06-09",
    ]);
    for (const r of late) {
      expect(must(must(r.state.sign).items[0]).as_of).toBe(`${r.key.date}T23:59:59Z`);
      expect(must(r.state.anchor).record_time).toBe("2026-06-12T09:00:00Z");
    }
  });
});

describe("corrections", () => {
  it("publishes a new revision that supersedes, with :rN ids and replaces", async () => {
    const env = makeEnv();
    const r1 = await runSnapshot(env.ctx, "2026-12-31");
    env.overrides.set("example.com/companies_onboarded_count@2026-12-31", "999");
    env.clock.set("2027-01-01T10:00:00Z");
    const r2 = await runCorrection(env.ctx, "2026-12-31", [
      "example.com/companies_onboarded_count",
    ]);
    expect(r2.key.revision).toBe(2);
    expect(r2.state.supersedes).toBe(must(r1.state.anchor).contract_id);
    const items = must(r2.state.sign).items;
    expect(items).toHaveLength(1);
    expect(must(items[0]).item_id).toBe(
      "example-equity:example.com/companies_onboarded_count:all:2026-12-31:r2",
    );
    expect(must(items[0]).replaces).toBe(
      "example-equity:example.com/companies_onboarded_count:all:2026-12-31",
    );
    expect(must(items[0]).value).toBe("999");
    await checkServed(env, items, must(r2.state.commit).root);
    expect(env.ledger.declarations).toHaveLength(2);
    expect(must(env.ledger.declarations[1]).commandId).toBe("cadf-example-equity-2026-12-31-r2");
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
      spec_version: "0.3",
      feed_id: "example-equity",
      date: "2026-12-31",
      snapshots: snaps,
    };
    expect(validateDocument("archive", doc)).toEqual([]);

    // The next day's rules read the corrected release.
    const prev = await env.store.loadPreviousRelease(
      "example-equity",
      "example.com/companies_onboarded_count",
      "2027-01-01",
    );
    expect(prev?.published_value).toBe("999");
  });

  it("refuses to correct a series the rule leaves absent (frozen before its first release)", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2026-12-31");
    await expect(
      runCorrection(env.ctx, "2026-12-31", ["example.com/ledger_transactions_submitted"]),
    ).rejects.toThrow(/frozen/);
    // The refusal leaves no unfinished revision behind, so a later valid
    // correction of that date is not blocked.
    expect(
      await env.store.loadSnapshot({ feed_id: "example-equity", date: "2026-12-31", revision: 2 }),
    ).toBeNull();
    const ok = await runCorrection(env.ctx, "2026-12-31", [
      "example.com/companies_onboarded_count",
    ]);
    expect(ok.key.revision).toBe(2);
  });

  it("refuses to resume an unfinished correction with a different series list", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2026-12-31");
    const ledger = env.ctx.adapters.ledger;
    env.ctx.adapters.ledger = ledgerWith(ledger, {
      advanceDeclaration: async () => {
        throw new Error("ledger down");
      },
    });
    await expect(
      runCorrection(env.ctx, "2026-12-31", ["example.com/companies_onboarded_count"]),
    ).rejects.toThrow(/ledger down/);
    env.ctx.adapters.ledger = ledger;
    await expect(
      runCorrection(env.ctx, "2026-12-31", ["example.com/cap_tables_count"]),
    ).rejects.toThrow(/unfinished correction/);
    const resumed = await runCorrection(env.ctx, "2026-12-31", [
      "example.com/companies_onboarded_count",
    ]);
    expect(resumed.status).toBe("published");
    expect(resumed.key.revision).toBe(2);
  });

  it("computes again when resuming a correction refused at its decide step", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2026-12-31");
    const key = { feed_id: "example-equity", date: "2026-12-31", revision: 2 };
    // The decide step fails after compute is saved (as when the rule refuses it).
    env.overrides.set("example.com/companies_onboarded_count@2026-12-31", "999");
    let refuse = true;
    const store = env.ctx.adapters.store;
    env.ctx.adapters.store = {
      openSnapshot: (k, s) => store.openSnapshot(k, s),
      loadSnapshot: (k) => store.loadSnapshot(k),
      loadMetricValue: (f, m, d) => store.loadMetricValue(f, m, d),
      discardCompute: (k) => store.discardCompute(k),
      latestDecidedDate: (f) => store.latestDecidedDate(f),
      saveStep: (k, s, o) => store.saveStep(k, s, o),
      ...logMethodsOf(store),
      async loadPreviousRelease(f, m, d) {
        if (refuse && d === "2026-12-31") throw new Error("refused at decide");
        return store.loadPreviousRelease(f, m, d);
      },
    };
    await expect(
      runCorrection(env.ctx, "2026-12-31", ["example.com/companies_onboarded_count"]),
    ).rejects.toThrow(/refused at decide/);
    const stuck = must(await env.store.loadSnapshot(key));
    expect(stuck.decide).toBeUndefined();
    const stale = must(stuck.compute).values.find(
      (v) => v.metric_key === "example.com/companies_onboarded_count",
    );
    expect(stale?.value).toBe("999");

    // The source is fixed; the resume reads it again instead of the refused values.
    refuse = false;
    env.overrides.set("example.com/companies_onboarded_count@2026-12-31", "1000");
    const resumed = await runCorrection(env.ctx, "2026-12-31", [
      "example.com/companies_onboarded_count",
    ]);
    expect(resumed.status).toBe("published");
    expect(resumed.key.revision).toBe(2);
    expect(must(must(resumed.state.sign).items[0]).value).toBe("1000");
    expect(env.ledger.declarations).toHaveLength(2);
  });

  it("keeps the compute step of a decided snapshot", async () => {
    const env = makeEnv();
    const r = await runSnapshot(env.ctx, "2026-12-31");
    await expect(env.store.discardCompute(r.key)).rejects.toThrow(/decided/);
    expect(must(await env.store.loadSnapshot(r.key)).compute).toEqual(r.state.compute);
  });
});

describe("pre-quarter preview", () => {
  it("says what the next quarter start would release, held-out contributors included", async () => {
    const env = makeEnv({ arrival: { from: "2027-02-01", disclosure: null } });
    env.clock.set("2027-03-25T00:31:00Z");
    await runThrough(env.ctx, "2027-03-24");
    const previews = await previewNextReleases(env.ctx, "2027-03-24");
    const v = must(previews.find((p) => p.metricKey === "equity/valuation_usd"));
    expect(v.releaseDate).toBe("2027-03-31");
    expect(v.decision.action).toBe("release");
    expect(v.decision.held_out).toEqual([
      { contributor_id: "co-big", rule: "large_change_holdout" },
    ]);
    // Marking it public in time lets it count at the quarter start.
    const env2 = makeEnv({ arrival: { from: "2027-02-01", disclosure: "public" } });
    env2.clock.set("2027-03-25T00:31:00Z");
    await runThrough(env2.ctx, "2027-03-24");
    const v2 = must(
      (await previewNextReleases(env2.ctx, "2027-03-24")).find(
        (p) => p.metricKey === "equity/valuation_usd",
      ),
    );
    expect(v2.decision.held_out).toBeUndefined();
    expect(BigInt(must(v2.decision.published_value))).toBeGreaterThan(
      BigInt(must(v.decision.published_value)),
    );
    // The preview saved nothing for the release date.
    expect(
      await env.store.loadSnapshot({ feed_id: "example-equity", date: "2027-03-31", revision: 1 }),
    ).toBeNull();
  }, 60_000);
});

describe("frozen metrics", () => {
  const LEDGER = "example.com/ledger_transactions_submitted";
  const CAP_TABLES = "example.com/cap_tables_count";
  const VALUATION = "equity/valuation_usd";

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
  async function engineFrozen(env: Env, date: string, series: string) {
    const metric = must(env.ctx.methodology.metrics.find((x) => x.key === series));
    return decideMetric({
      metric,
      frozen: true,
      date,
      value: null,
      thresholdByValue: null,
      previous: await env.store.loadPreviousRelease("example-equity", series, date),
      releasedAt: "2027-01-01T00:31:00Z",
    });
  }

  it("a frozen metric whose source throws does not block a snapshot (never released)", async () => {
    const env = makeEnv();
    const calls = failing(env, "example.ledger_activity");
    const r = await runSnapshot(env.ctx, "2026-12-31");
    expect(r.status).toBe("published");
    expect(calls).toEqual([]);
    expect(byMetric(must(r.state.sign).items, LEDGER)).toBeUndefined();
    const decision = must(must(r.state.decide).decisions.find((d) => d.metric_key === LEDGER));
    const expected = await engineFrozen(env, "2026-12-31", LEDGER);
    expect(decision).toEqual(expected.decision);
    expect(decision.outcomes).toEqual(["frozen", "absent"]);
  });

  it("a frozen metric whose source throws is held at its last release, as the engine holds it", async () => {
    const base = parseMethodology(methodologyText);
    const env = makeEnv({ methodology: withRule(base, LEDGER, false, "ledger-unfrozen") });
    const first = await runSnapshot(env.ctx, "2026-12-30");
    const released = must(byMetric(must(first.state.sign).items, LEDGER));

    env.ctx.methodology = withRule(base, LEDGER, true, "ledger-frozen");
    const calls = failing(env, "example.ledger_activity");
    const expected = await engineFrozen(env, "2026-12-31", LEDGER);
    const r = await runSnapshot(env.ctx, "2026-12-31");
    expect(r.status).toBe("published");
    expect(calls).toEqual([]);
    const decision = must(must(r.state.decide).decisions.find((d) => d.metric_key === LEDGER));
    expect(decision).toEqual(expected.decision);
    expect(decision.outcomes).toEqual(["frozen"]);
    const item = must(byMetric(must(r.state.sign).items, LEDGER));
    expect(item.value).toBe(released.value);
    expect(item.release).toEqual(expected.release);
    expect(item.release.value_as_of).toBe(released.release.value_as_of);
    expect(item.release.next_release_not_before).toBeNull();
    expect(item.privacy.suppression).toBe(expected.suppression);
    await checkServed(env, must(r.state.sign).items, must(r.state.commit).root);
  });

  it("still computes a frozen metric that an unfrozen metric reads as threshold_by", async () => {
    const base = parseMethodology(methodologyText);
    const open = makeEnv();
    const frozen = makeEnv({ methodology: withRule(base, CAP_TABLES, true, "cap-frozen") });
    const a = await runSnapshot(open.ctx, "2026-12-31");
    const b = await runSnapshot(frozen.ctx, "2026-12-31");
    const value = (s: typeof a) =>
      must(s.state.compute).values.find((v) => v.metric_key === CAP_TABLES);
    expect(value(b)).toEqual(value(a));
    const valuation = (s: typeof a) =>
      must(s.state.decide).decisions.find((d) => d.metric_key === VALUATION);
    expect(valuation(b)).toEqual(valuation(a));
    // A failing source for it still blocks: the unfrozen metric's decision needs it.
    const blocked = makeEnv({ methodology: withRule(base, CAP_TABLES, true, "cap-frozen") });
    failing(blocked, "example.registers");
    await expect(runSnapshot(blocked.ctx, "2026-12-31")).rejects.toThrow(/source unavailable/);
  });
});

describe("corrections at an assigned revision", () => {
  const SERIES = ["example.com/companies_onboarded_count"];

  it("returns the assigned revision once it is published instead of opening another", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2026-12-31");
    const revision = await nextCorrectionRevision(env.ctx, "2026-12-31");
    expect(revision).toBe(2);
    env.overrides.set("example.com/companies_onboarded_count@2026-12-31", "999");
    const first = await runCorrection(env.ctx, "2026-12-31", SERIES, { revision });
    const again = await runCorrection(env.ctx, "2026-12-31", SERIES, { revision });
    expect(again.key.revision).toBe(2);
    expect(again.status).toBe("published");
    expect(again.state.publish).toEqual(first.state.publish);
    expect(env.ledger.declarations).toHaveLength(2);
    expect(
      await env.store.loadSnapshot({ feed_id: "example-equity", date: "2026-12-31", revision: 3 }),
    ).toBeNull();
    // A different series list is still refused for the finished revision.
    await expect(
      runCorrection(env.ctx, "2026-12-31", ["example.com/cap_tables_count"], { revision }),
    ).rejects.toThrow(/correction of example.com\/companies_onboarded_count/);
    // Without a revision, a new request corrects the date again.
    expect(await nextCorrectionRevision(env.ctx, "2026-12-31")).toBe(3);
  });

  it("refuses a revision that is neither the latest nor the next", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2026-12-31");
    await expect(runCorrection(env.ctx, "2026-12-31", SERIES, { revision: 3 })).rejects.toThrow(
      /not the correction to run/,
    );
    await expect(runCorrection(env.ctx, "2026-12-31", SERIES, { revision: 1 })).rejects.toThrow(
      /2 or more/,
    );
    expect(env.ledger.declarations).toHaveLength(1);
  });
});

describe("corrections the rule holds", () => {
  const ONBOARDED = "example.com/companies_onboarded_count";
  const HOLDERS = "equity/holders_count";
  const VALUATION = "equity/valuation_usd";
  const revision2 = { feed_id: "example-equity", date: "2027-01-01", revision: 2 };

  it("refuses to correct a frozen series and opens no revision", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2026-12-31");
    await runSnapshot(env.ctx, "2027-01-01");
    const frozen = { ...env.ctx, methodology: { ...env.ctx.methodology, name: "frozen" } };
    frozen.methodology.metrics = frozen.methodology.metrics.map((m) =>
      m.key === ONBOARDED ? { ...m, rule: { ...m.rule, freeze: true } } : m,
    );
    await expect(runCorrection(frozen, "2027-01-01", [ONBOARDED])).rejects.toThrow(/is frozen/);
    expect(await env.store.loadSnapshot(revision2)).toBeNull();
    expect(env.ledger.declarations).toHaveLength(2);
  });

  it("refuses to correct a quarter_start series on a day that is not a release day", async () => {
    const env = makeEnv();
    await runSnapshot(env.ctx, "2026-12-31");
    await runSnapshot(env.ctx, "2027-01-01");
    await expect(runCorrection(env.ctx, "2027-01-01", [HOLDERS])).rejects.toThrow(
      /not a quarter_start release day/,
    );
    expect(await env.store.loadSnapshot(revision2)).toBeNull();
  });

  it("refuses at decide a correction the rule holds for its computed inputs", async () => {
    const env = makeEnv();
    const r1 = await runSnapshot(env.ctx, "2026-12-31");
    // The source now returns no contributors: the rule holds the previous value.
    env.ctx.adapters.sources = {
      ...env.ctx.adapters.sources,
      "example.valuations": fixtureSource(() => "1"),
    };
    await expect(runCorrection(env.ctx, "2026-12-31", [VALUATION])).rejects.toThrow(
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
      loadMetricValue: (f, m, d) => env.store.loadMetricValue(f, m, d),
      discardCompute: (k) => env.store.discardCompute(k),
      latestDecidedDate: (f) => env.store.latestDecidedDate(f),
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
    await expect(runSnapshot(env.ctx, "2026-12-31")).rejects.toThrow(/injected crash/);
    env.ctx.adapters.store = env.store;
    await expect(runSnapshot({ ...env.ctx, methodology: m1 }, "2026-12-31")).rejects.toThrow(
      /runs of one feed overlapped/,
    );
    expect(env.ledger.declarations).toHaveLength(0);
  });
});

describe("runThrough over a store without incompleteDates", () => {
  it("publishes the same snapshots, reading every day", async () => {
    const fast = makeEnv();
    let reads = 0;
    const slow = makeEnv({
      store: (inner) => ({
        openSnapshot: (k, s) => inner.openSnapshot(k, s),
        loadSnapshot: (k) => {
          reads++;
          return inner.loadSnapshot(k);
        },
        loadPreviousRelease: (f, m, d) => inner.loadPreviousRelease(f, m, d),
        loadMetricValue: (f, m, d) => inner.loadMetricValue(f, m, d),
        discardCompute: (k) => inner.discardCompute(k),
        latestDecidedDate: (f) => inner.latestDecidedDate(f),
        saveStep: (k, s, o) => inner.saveStep(k, s, o),
        ...logMethodsOf(inner),
      }),
    });
    const a = await runThrough(fast.ctx, "2026-06-10");
    const b = await runThrough(slow.ctx, "2026-06-10");
    expect(b.map((r) => r.state)).toEqual(a.map((r) => r.state));
    reads = 0;
    expect(await runThrough(slow.ctx, "2026-06-12")).toHaveLength(2);
    // Every day, and the head each new snapshot follows (for its observers, then its
    // published_at), and before each the day's own state and the last release's unit, with
    // whether its date was corrected; and once whether the newest day in the log is published.
    expect(reads).toBe(23);
    // With incompleteDates, only the two new days, their heads and the newest day in the log are read.
    const fastStore = fast.store;
    let fastReads = 0;
    const load = fastStore.loadSnapshot.bind(fastStore);
    fastStore.loadSnapshot = (k) => {
      fastReads++;
      return load(k);
    };
    expect(await runThrough(fast.ctx, "2026-06-12")).toHaveLength(2);
    expect(fastReads).toBe(13);
  });
});
