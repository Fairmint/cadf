/**
 * Contract cases for the adapters a publisher writes: `storeContract` for a
 * `Store` and `archiveContract` for an `ArchiveWriter`. Each case is a name
 * and a function that rejects when the adapter breaks the contract, so any
 * test runner can run them:
 *
 *     for (const { name, run } of storeContract(() => new MyStore(emptyDatabase()))) {
 *       it(name, run);
 *     }
 *
 * They matter most for the store: a wrong `loadPreviousRelease` publishes a
 * wrong decision, and a wrong `appendLog` forks the feed's log, and neither can
 * be undone once anchored. The steps they save come from the real publisher,
 * so an adapter that maps them to columns sees what it will see in use.
 *
 * A minor version may add cases.
 */
import { sha256Hex, utf8 } from "../core/bytes.js";
import { canonicalize } from "../core/canonical-json.js";
import { ed25519SeedSigner } from "../core/signing.js";
import { SPEC_VERSION } from "../core/types.js";
import {
  type ArchiveWriter,
  dailySumSource,
  fixtureSource,
  isSnapshotComplete,
  ManualClock,
  MemoryArchive,
  MemoryLedger,
  MemoryStore,
  type Methodology,
  type MethodologyMetric,
  type ObserverChange,
  type PublisherContext,
  runCorrection,
  runSnapshot,
  type SnapshotKey,
  type SnapshotState,
  STEPS,
  type StepName,
  type StepOutputs,
  type Store,
} from "../publisher/index.js";
import { addDuration } from "../rules/schedule.js";

/** One case of a contract. `run` rejects, with a sentence, when the adapter breaks it. */
export interface ContractCase {
  name: string;
  run(): Promise<void>;
}

/** Makes the adapter a case runs against. */
type Factory<T> = () => T | Promise<T>;

/* ------------------------------------------------------------------ */
/* Assertions: no test runner, no Node.js                              */
/* ------------------------------------------------------------------ */

function text(value: unknown): string {
  return value === undefined ? "nothing" : canonicalize(value, { numbers: "allow" });
}

/** Compares as JSON, so member order and an absent against an undefined member do not matter. */
function equal(actual: unknown, expected: unknown, what: string): void {
  if (text(actual) !== text(expected)) {
    throw new Error(`${what}: expected ${text(expected)}, got ${text(actual)}`);
  }
}

function truthy(value: unknown, what: string): void {
  if (!value) throw new Error(what);
}

async function refused(work: Promise<unknown>, what: string): Promise<void> {
  const succeeded = await work.then(
    () => true,
    () => false,
  );
  if (succeeded) throw new Error(`${what}: must be refused, and succeeded`);
}

function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`contract fixture: no ${what}`);
  return value;
}

/* ------------------------------------------------------------------ */
/* A feed to take steps from                                           */
/* ------------------------------------------------------------------ */

const FEED = "contract-feed";
/** The feed's first `as_of`; the flow's first period starts a day before. */
const START = "2026-12-31T00:00:00Z";
const FLOW_START = "2026-12-30T00:00:00Z";
const nextDay = (instant: string): string => addDuration(instant, "P1D");
const ASSET = "registry-scoped/example%3Acontract";
const DAILY = "example.com/active_users";
const QUARTERLY = "example.com/assets_usd";
const SPLIT = `example.com/supply:${ASSET}:currency=eur`;
const FLOW = "example.com/transfers";
/** The series key of a metric with no dimensions. */
const seriesOf = (metric: string): string => `${metric}:${ASSET}`;

function metric(key: string, over: Partial<MethodologyMetric>): MethodologyMetric {
  return {
    key,
    kind: "point",
    unit: "count",
    source_key: "points",
    description: key,
    asset: { id_scheme: "registry-scoped", id: "example:contract", asset_class: "example" },
    ...over,
  };
}

function contractMethodology(feedId: string): Methodology {
  return {
    name: "contract-0.1",
    feed_id: feedId,
    spec_version: SPEC_VERSION,
    description: "Contract cases",
    metrics: [
      metric(DAILY, {}),
      metric(QUARTERLY, {
        source_key: "parts",
        unit: "usd",
        rule: {
          schedule: { every: "P3M", from: "2027-01-01T00:00:00Z" },
          max_share: "0.6",
        },
      }),
      metric("example.com/supply", { dimensions: { currency: "eur" } }),
      metric(FLOW, { kind: "flow", source_key: "days", series_start: FLOW_START }),
    ],
  };
}

function contractContext(store: Store, feedId: string, offset: () => number): PublisherContext {
  const clock = new ManualClock("2027-01-05T00:31:00Z");
  let salt = 0;
  return {
    methodology: contractMethodology(feedId),
    config: {
      network: "devnet",
      mode: "root",
      methodologyUrl: (name) => `https://feed.example.test/methodology/${name}`,
      observers: ["reader::1220aa"],
    },
    adapters: {
      sources: {
        points: fixtureSource((_key, asOf) => String(100 + offset() + Number(asOf.slice(8, 10)))),
        parts: fixtureSource(() => ({
          value: "300",
          contributions: ["a", "b", "c"].map((contributor_id) => ({
            contributor_id,
            value: "100",
            disclosure: contributor_id === "a" ? ("public" as const) : null,
          })),
        })),
        days: dailySumSource(() => "5"),
      },
      store,
      ledger: new MemoryLedger(clock),
      signer: ed25519SeedSigner("contract-key", new Uint8Array(32).fill(9)),
      archive: new MemoryArchive(),
      clock,
      salt: () => sha256Hex(utf8(`contract-salt-${feedId}-${salt++}`)),
    },
  };
}

/** What `publishFeed` publishes, in log order: three snapshots, then a correction of the first. */
const DAYS = [START, nextDay(START), nextDay(nextDay(START))] as const;
const LAST = DAYS[2];
const CORRECTION: SnapshotKey = { feed_id: FEED, as_of: START, revision: 2 };
/** What the reference store holds besides: the last snapshot's daily value withdrawn, and given again. */
const WITHDRAWAL: SnapshotKey = { feed_id: FEED, as_of: LAST, revision: 2 };
const GIVEN_AGAIN: SnapshotKey = { feed_id: FEED, as_of: LAST, revision: 3 };

function dayKey(asOf: string): SnapshotKey {
  return { feed_id: FEED, as_of: asOf, revision: 1 };
}

/** Publishes the contract feed over `store`: the snapshots, then the correction. */
async function publishFeed(
  store: Store,
  feedId = FEED,
  options: { withdraws?: boolean } = {},
): Promise<void> {
  let offset = 0;
  const ctx = contractContext(store, feedId, () => offset);
  const later = (ms: number) => (ctx.adapters.clock as ManualClock).advance(ms);
  for (const asOf of DAYS) await runSnapshot(ctx, asOf);
  offset = 1;
  // An item is corrected only after its release.
  later(1_000);
  await runCorrection(ctx, START, [DAILY]);
  if (!options.withdraws) return;
  later(1_000);
  await runCorrection(ctx, LAST, [DAILY], { withdraw: true });
  later(1_000);
  await runCorrection(ctx, LAST, [DAILY]);
}

/** The feed as the reference store holds it, for its saved steps. */
async function reference(): Promise<MemoryStore> {
  const store = new MemoryStore();
  await publishFeed(store, FEED, { withdraws: true });
  return store;
}

async function finished(from: Store, key: SnapshotKey): Promise<SnapshotState> {
  return must(await from.loadSnapshot(key), `snapshot ${key.as_of} r${key.revision}`);
}

/**
 * Copies a finished snapshot's steps into `store` up to and including
 * `through`, in the publisher's order: its log entry is reserved after the
 * commit step. Past that step, replay the snapshots in log order: a store may
 * refuse a log step that does not name the position it gave.
 */
async function replay(store: Store, state: SnapshotState, through: StepName): Promise<void> {
  await store.openSnapshot(state.key, state.supersedes);
  for (const step of STEPS) {
    if (step === "log") {
      const size = (await store.loadLog(state.key.feed_id)).length;
      await store.appendLog(state.key.feed_id, size, [state.key]);
    }
    await store.saveStep(state.key, step, must(state[step], step));
    if (step === through) return;
  }
}

/** The same output with one member changed, so it is another output for its step. */
function altered<S extends StepName>(step: S, output: StepOutputs[S]): StepOutputs[S] {
  const copy = structuredClone(output);
  const edits: { [K in StepName]: (o: StepOutputs[K]) => void } = {
    compute: (o) => {
      for (const v of o.values) v.value = "1";
    },
    decide: (o) => {
      for (const d of o.decisions) d.reason = "another reason";
    },
    commit: (o) => {
      o.root = "0".repeat(64);
    },
    log: (o) => {
      o.declaration_history.root = "0".repeat(64);
    },
    anchor: (o) => {
      o.contract_id = "00another";
    },
    sign: (o) => {
      for (const i of o.items) i.value = "1";
    },
    archive: (o) => {
      for (const x of o.objects) x.version_id = "another";
    },
    publish: (o) => {
      o.published_at = "2027-02-01T00:00:00Z";
    },
  };
  edits[step](copy);
  return copy;
}

function observerChange(contractId: string, observers: string[]): ObserverChange {
  return {
    contract_id: contractId,
    update_id: `1220${sha256Hex(utf8(contractId))}`,
    record_time: "2027-01-05T00:32:00Z",
    created_event_blob: "AAAA",
    command_id: `cadf-${FEED}-observers-${contractId}`,
    observers,
  };
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

/**
 * The cases a `Store` must pass. `factory` returns a new store with nothing in
 * it, for each case (a fresh schema, or one whose tables were just emptied).
 * The feed ids are `contract-feed` and `contract-feed-2`.
 */
export function storeContract(factory: Factory<Store>): ContractCase[] {
  const it = (name: string, test: (store: Store) => Promise<void>): ContractCase => ({
    name: `store: ${name}`,
    run: async () => test(await factory()),
  });
  /** A case that replays snapshots of the reference feed. */
  const withFeed = (
    name: string,
    test: (store: Store, feed: MemoryStore) => Promise<void>,
  ): ContractCase => it(name, async (store) => test(store, await reference()));

  return [
    it("opens a snapshot once, and has none before", async (store) => {
      const key = dayKey(START);
      equal(await store.loadSnapshot(key), null, "an unknown snapshot");
      const opened = await store.openSnapshot(key, null);
      equal(opened, { key, supersedes: null }, "the opened snapshot");
      equal(await store.openSnapshot(key, null), opened, "the snapshot opened again");
      equal(await store.loadSnapshot(key), opened, "the loaded snapshot");
    }),

    withFeed("returns every step exactly as saved", async (store, feed) => {
      for (const asOf of DAYS) await replay(store, await finished(feed, dayKey(asOf)), "publish");
      await replay(store, await finished(feed, CORRECTION), "publish");
      for (const key of [...DAYS.map(dayKey), CORRECTION]) {
        const saved = await store.loadSnapshot(key);
        const expected = await finished(feed, key);
        for (const step of STEPS) {
          equal(saved?.[step], expected[step], `${step} of ${key.as_of} r${key.revision}`);
        }
        equal(saved, expected, `snapshot ${key.as_of} r${key.revision}`);
      }
    }),

    withFeed("keeps what a compute step says is frozen", async (store, feed) => {
      const { key, compute } = await finished(feed, dayKey(START));
      const frozen = { series: [DAILY], tags: ["contract-tag"] };
      const output = { ...must(compute, "compute"), frozen };
      await store.openSnapshot(key, null);
      await store.saveStep(key, "compute", output);
      equal((await store.loadSnapshot(key))?.compute, output, "the saved step");
      await store.saveStep(key, "compute", structuredClone(output));
    }),

    withFeed("saves a step again when it is the same, and refuses another", async (store, feed) => {
      const state = await finished(feed, dayKey(START));
      await replay(store, state, "compute");
      // Each step is tried right after it is saved, and once more when all are.
      const check = async (step: StepName) => {
        const output = must(state[step], step);
        await store.saveStep(state.key, step, structuredClone(output));
        await refused(store.saveStep(state.key, step, altered(step, output)), `another ${step}`);
        equal((await store.loadSnapshot(state.key))?.[step], output, `${step} after a refusal`);
      };
      await check("compute");
      for (const step of STEPS.slice(1)) {
        if (step === "log") await store.appendLog(FEED, 0, [state.key]);
        await store.saveStep(state.key, step, must(state[step], step));
        await check(step);
      }
      for (const step of STEPS) await check(step);
    }),

    withFeed("lets one of two writers save a step with different content", async (store, feed) => {
      const { key, compute } = await finished(feed, dayKey(START));
      const mine = must(compute, "compute");
      const theirs = altered("compute", mine);
      await store.openSnapshot(key, null);
      const results = await Promise.allSettled([
        store.saveStep(key, "compute", mine),
        store.saveStep(key, "compute", theirs),
      ]);
      const saved = results.filter((r) => r.status === "fulfilled").length;
      equal(saved, 1, "writers that succeeded");
      const winner = results[0]?.status === "fulfilled" ? mine : theirs;
      equal((await store.loadSnapshot(key))?.compute, winner, "the saved step");
    }),

    withFeed("lets two writers save the same step", async (store, feed) => {
      const { key, compute } = await finished(feed, dayKey(START));
      const output = must(compute, "compute");
      await store.openSnapshot(key, null);
      await Promise.all([
        store.saveStep(key, "compute", output),
        store.saveStep(key, "compute", structuredClone(output)),
      ]);
      equal((await store.loadSnapshot(key))?.compute, output, "the saved step");
    }),

    withFeed("drops a compute step only until the decision is saved", async (store, feed) => {
      const state = await finished(feed, dayKey(START));
      await store.openSnapshot(state.key, null);
      await store.discardCompute(state.key);
      await store.saveStep(state.key, "compute", must(state.compute, "compute"));
      await store.discardCompute(state.key);
      equal((await store.loadSnapshot(state.key))?.compute, undefined, "a dropped compute");
      const again = altered("compute", must(state.compute, "compute"));
      await store.saveStep(state.key, "compute", again);
      equal((await store.loadSnapshot(state.key))?.compute, again, "the step computed again");
      await store.saveStep(state.key, "decide", must(state.decide, "decide"));
      await refused(store.discardCompute(state.key), "dropping the compute of a decided snapshot");
      equal((await store.loadSnapshot(state.key))?.compute, again, "a decided snapshot's compute");
    }),

    withFeed("names the latest decided snapshot", async (store, feed) => {
      equal(await store.latestDecided(FEED), null, "an empty store");
      await replay(store, await finished(feed, dayKey(DAYS[0])), "publish");
      await replay(store, await finished(feed, dayKey(DAYS[1])), "compute");
      equal(await store.latestDecided(FEED), DAYS[0], "with a later day only computed");
      const next = must((await finished(feed, dayKey(DAYS[1]))).decide, "decide");
      await store.saveStep(dayKey(DAYS[1]), "decide", next);
      equal(await store.latestDecided(FEED), DAYS[1], "once that day is decided");
    }),

    withFeed("finds the latest release before a snapshot", async (store, feed) => {
      const before = (series: string, asOf: string) =>
        store.loadPreviousRelease(FEED, series, asOf);
      equal(await before(seriesOf(DAILY), LAST), null, "with nothing released");
      await replay(store, await finished(feed, dayKey(DAYS[0])), "publish");
      // Decided is enough: a saved decision never changes.
      await replay(store, await finished(feed, dayKey(DAYS[1])), "decide");
      equal(await before(seriesOf(DAILY), DAYS[0]), null, "before the first release");
      equal(
        (await before(seriesOf(DAILY), DAYS[1]))?.as_of,
        DAYS[0],
        "the date asked for is excluded",
      );
      equal(
        (await before(seriesOf(DAILY), LAST))?.as_of,
        DAYS[1],
        "a day decided and not published",
      );
      equal(await before(seriesOf("example.com/unknown"), LAST), null, "an unknown series");
      for (const series of [seriesOf(DAILY), seriesOf(QUARTERLY), SPLIT, seriesOf(FLOW)]) {
        for (const asOf of [DAYS[1], LAST]) {
          equal(
            await before(series, asOf),
            await releaseBefore(feed, series, asOf),
            `the release of ${series} before ${asOf}`,
          );
        }
      }
      const flow = await before(seriesOf(FLOW), LAST);
      equal([flow?.period_start, flow?.period_end], [DAYS[0], DAYS[1]], "a flow's released period");
      truthy(
        (await before(seriesOf(QUARTERLY), LAST))?.counted?.length,
        "a release's counted contributions",
      );
    }),

    withFeed("passes over a snapshot that only repeats a release", async (store, feed) => {
      for (const asOf of DAYS) await replay(store, await finished(feed, dayKey(asOf)), "publish");
      const held = await store.loadPreviousRelease(FEED, seriesOf(QUARTERLY), nextDay(LAST));
      equal(held?.as_of, DAYS[1], "the release, not the snapshot after that held it");
    }),

    withFeed("counts a correction only once it is anchored", async (store, feed) => {
      const value = async () =>
        (await store.loadPreviousRelease(FEED, seriesOf(DAILY), DAYS[1]))?.published_value;
      const published = async (key: SnapshotKey) =>
        (await finished(feed, key)).decide?.decisions.find((d) => d.metric_key === seriesOf(DAILY))
          ?.published_value;
      const correction = await finished(feed, CORRECTION);
      for (const asOf of DAYS) await replay(store, await finished(feed, dayKey(asOf)), "publish");
      await replay(store, correction, "log");
      equal(await value(), await published(dayKey(START)), "with the correction not anchored");
      await store.saveStep(CORRECTION, "anchor", must(correction.anchor, "anchor"));
      equal(await value(), await published(CORRECTION), "with the correction anchored");
      // A series the correction does not hold keeps its release.
      const other = await store.loadPreviousRelease(FEED, SPLIT, DAYS[1]);
      equal(other?.as_of, START, "a series the correction leaves alone");
    }),

    withFeed(
      "passes over a withdrawn release, and says what was withdrawn",
      async (store, feed) => {
        for (const asOf of DAYS) await replay(store, await finished(feed, dayKey(asOf)), "publish");
        await replay(store, await finished(feed, CORRECTION), "publish");
        const read = async () => [
          (await store.loadPreviousRelease(FEED, seriesOf(DAILY), nextDay(LAST)))?.as_of ?? null,
          await store.latestWithdrawal(FEED, seriesOf(DAILY), nextDay(LAST)),
        ];
        equal(await read(), [LAST, null], "with nothing withdrawn");
        const withdrawal = await finished(feed, WITHDRAWAL);
        await replay(store, withdrawal, "log");
        equal(await read(), [LAST, null], "with the withdrawal not anchored");
        for (const step of ["anchor", "sign", "archive", "publish"] as const)
          await store.saveStep(WITHDRAWAL, step, must(withdrawal[step], step));
        equal(await read(), [DAYS[1], LAST], "with the withdrawal anchored");
        equal(
          await store.latestWithdrawal(FEED, seriesOf(DAILY), LAST),
          null,
          "the withdrawal before its own snapshot",
        );
        equal(
          await store.latestWithdrawal(FEED, SPLIT, nextDay(LAST)),
          null,
          "a series that was not withdrawn",
        );
        await replay(store, await finished(feed, GIVEN_AGAIN), "anchor");
        equal(await read(), [LAST, null], "with the value given again");
      },
    ),

    withFeed("lists the snapshots opened, and which are complete", async (store, feed) => {
      const [first, second, third] = DAYS;
      const list = (from: string, through: string) => store.listSnapshots(FEED, from, through);
      equal(await list(first, third), [], "an empty store");
      await replay(store, await finished(feed, dayKey(first)), "publish");
      await replay(store, await finished(feed, dayKey(second)), "archive");
      // Decided with nothing to publish: complete.
      const empty = await finished(feed, dayKey(third));
      await store.openSnapshot(empty.key, null);
      await store.saveStep(empty.key, "compute", must(empty.compute, "compute"));
      await store.saveStep(empty.key, "decide", { decisions: [], items: [] });
      truthy(
        isSnapshotComplete(await store.loadSnapshot(empty.key)),
        "an empty snapshot is complete",
      );
      const all = [
        { as_of: first, complete: true },
        { as_of: second, complete: false },
        { as_of: third, complete: true },
      ];
      equal(await list(first, nextDay(third)), all, "with one published, one not and one empty");
      equal(await list(second, second), [all[1]], "a range of one instant");
      equal(await list(nextDay(third), nextDay(third)), [], "a range with none");
    }),

    withFeed("appends to the log at its end only", async (store, feed) => {
      const [a, b, c] = DAYS.map(dayKey) as [SnapshotKey, SnapshotKey, SnapshotKey];
      equal(await store.loadLog(FEED), [], "an empty log");
      await replay(store, await finished(feed, a), "decide");
      await refused(store.appendLog(FEED, 0, [a]), "a snapshot with no commit step");
      await store.saveStep(a, "commit", must((await finished(feed, a)).commit, "commit"));
      await refused(store.appendLog(FEED, 1, [a]), "a position past the end");
      await store.appendLog(FEED, 0, [a]);
      await store.appendLog(FEED, 0, [a]);
      equal((await store.loadLog(FEED)).length, 1, "an append repeated");
      for (const key of [b, c]) await replay(store, await finished(feed, key), "commit");
      await refused(store.appendLog(FEED, 0, [b]), "a position another snapshot holds");
      await refused(store.appendLog(FEED, 1, [a]), "a second position for a snapshot");
      await store.appendLog(FEED, 1, [b, c]);
      equal(
        (await store.loadLog(FEED)).map((r) => [r.log_index, r.key.as_of]),
        [a, b, c].map((k, i) => [i, k.as_of]),
        "the log's entries, in order",
      );
      equal((await store.loadSnapshot(c))?.log_index, 2, "a snapshot's position");
    }),

    withFeed("lets one of two writers append at a position", async (store, feed) => {
      const [a, b] = DAYS.map(dayKey) as [SnapshotKey, SnapshotKey];
      for (const key of [a, b]) await replay(store, await finished(feed, key), "commit");
      const results = await Promise.allSettled([
        store.appendLog(FEED, 0, [a]),
        store.appendLog(FEED, 0, [b]),
      ]);
      equal(results.filter((r) => r.status === "fulfilled").length, 1, "writers that succeeded");
      const log = await store.loadLog(FEED);
      equal(
        log.map((r) => r.key.as_of),
        [results[0]?.status === "fulfilled" ? a.as_of : b.as_of],
        "the log",
      );
    }),

    withFeed("describes a log entry as its steps are saved", async (store, feed) => {
      const state = await finished(feed, dayKey(START));
      await replay(store, state, "commit");
      await store.appendLog(FEED, 0, [state.key]);
      const reserved = {
        log_index: 0,
        key: state.key,
        merkle_root: state.commit?.root,
        contract_id: null,
        history: null,
        observer_changes: [],
        active: false,
      };
      equal((await store.loadLog(FEED))[0], reserved, "an entry only reserved");
      await store.saveStep(state.key, "log", must(state.log, "log"));
      const planned = { ...reserved, history: state.log?.declaration_history };
      equal((await store.loadLog(FEED))[0], planned, "an entry planned");
      await store.saveStep(state.key, "anchor", must(state.anchor, "anchor"));
      const contractId = must(state.anchor, "anchor").contract_id;
      const anchored = { ...planned, contract_id: contractId, active: true };
      equal((await store.loadLog(FEED))[0], anchored, "an entry anchored");
      await store.markArchived(FEED, ["00unknown", contractId]);
      await store.markArchived(FEED, [contractId]);
      equal((await store.loadLog(FEED))[0], { ...anchored, active: false }, "an entry archived");
    }),

    withFeed("records an observer change of the newest declaration only", async (store, feed) => {
      const state = await finished(feed, dayKey(START));
      const contractId = must(state.anchor, "anchor").contract_id;
      const removal = observerChange("00removal", []);
      const addition = observerChange("00addition", ["other::1220bb"]);
      await replay(store, state, "log");
      await refused(
        store.saveObserverChange(FEED, 0, contractId, removal),
        "a change of an entry not anchored",
      );
      await store.saveStep(state.key, "anchor", must(state.anchor, "anchor"));
      await store.saveObserverChange(FEED, 0, contractId, removal);
      await store.saveObserverChange(FEED, 0, contractId, removal);
      await refused(
        store.saveObserverChange(FEED, 0, contractId, addition),
        "a change of a declaration already replaced",
      );
      await store.saveObserverChange(FEED, 0, removal.contract_id, addition);
      const entry = (await store.loadLog(FEED))[0];
      equal(entry?.observer_changes, [removal, addition], "the changes, oldest first");
      equal(entry?.contract_id, contractId, "the declaration that anchored the entry");
      equal(entry?.active, true, "an entry whose newest declaration is active");
      await store.markArchived(FEED, [addition.contract_id]);
      equal((await store.loadLog(FEED))[0]?.active, false, "its newest declaration archived");
    }),

    withFeed("hands out copies", async (store, feed) => {
      const state = await finished(feed, dayKey(START));
      await replay(store, state, "publish");
      const loaded = must(await store.loadSnapshot(state.key), "snapshot");
      if (loaded.publish) loaded.publish.published_at = "changed";
      if (loaded.compute) loaded.compute.values = [];
      equal(await store.loadSnapshot(state.key), state, "a snapshot after its copy was changed");
    }),

    it("publishes a feed as the reference store does", async (store) => {
      const expected = await reference();
      await publishFeed(store, FEED, { withdraws: true });
      for (const key of [...DAYS.map(dayKey), CORRECTION]) {
        equal(
          await store.loadSnapshot(key),
          await expected.loadSnapshot(key),
          `snapshot ${key.as_of} r${key.revision}`,
        );
      }
      equal(await store.loadLog(FEED), await expected.loadLog(FEED), "the log");
    }),

    it("keeps feeds apart", async (store) => {
      const other = `${FEED}-2`;
      await publishFeed(store);
      equal(await store.loadLog(other), [], "another feed's log");
      equal(await store.latestDecided(other), null, "another feed's latest snapshot");
      equal(
        await store.loadPreviousRelease(other, DAILY, LAST),
        null,
        "another feed's previous release",
      );
      const log = await store.loadLog(FEED);
      await publishFeed(store, other);
      equal(await store.loadLog(FEED), log, "the first feed's log");
      equal((await store.loadLog(other)).length, log.length, "the second feed's log");
    }),
  ];
}

/** The reference store's answer with the correction left out, as before it was anchored. */
async function releaseBefore(feed: MemoryStore, series: string, asOf: string) {
  const days = new MemoryStore();
  for (const d of DAYS) await replay(days, await finished(feed, dayKey(d)), "decide");
  return days.loadPreviousRelease(FEED, series, asOf);
}

/* ------------------------------------------------------------------ */
/* Archive                                                             */
/* ------------------------------------------------------------------ */

/**
 * The cases an `ArchiveWriter` must pass. `factory` returns an archive that
 * does not hold the keys under `contract-feed/`; a write-once bucket needs a
 * new prefix for each case. When it has a `get`, what it reads back is checked
 * too.
 */
export function archiveContract(factory: Factory<ArchiveWriter>): ContractCase[] {
  const it = (name: string, test: (archive: ArchiveWriter) => Promise<void>): ContractCase => ({
    name: `archive: ${name}`,
    run: async () => test(await factory()),
  });
  const KEY = `${FEED}/methodology/contract-0.1.json`;
  const put = (archive: ArchiveWriter, body: string, key = KEY) =>
    archive.put(key, utf8(body), "application/json");
  const reads = async (archive: ArchiveWriter, body: string | null, what: string, key = KEY) => {
    if (archive.get) equal(await archive.get(key), body, what);
  };

  return [
    it("writes an object and names its version", async (archive) => {
      await reads(archive, null, "a key it does not hold");
      const { versionId } = await put(archive, '{"a":"é"}');
      truthy(typeof versionId === "string" && versionId !== "", "put must return a version id");
      await reads(archive, '{"a":"é"}', "the object");
    }),
    it("accepts the same bytes again as the same version", async (archive) => {
      const first = await put(archive, '{"a":"1"}');
      equal(await put(archive, '{"a":"1"}'), first, "the version of a repeated write");
    }),
    it("refuses other bytes under a key it holds", async (archive) => {
      const first = await put(archive, '{"a":"1"}');
      await refused(put(archive, '{"a":"2"}'), "other bytes");
      await reads(archive, '{"a":"1"}', "the object after a refused write");
      equal(await put(archive, '{"a":"1"}'), first, "the version after a refused write");
    }),
    it("lets one of two writers create an object", async (archive) => {
      const bodies = ['{"a":"1"}', '{"a":"2"}'];
      const results = await Promise.allSettled(bodies.map((b) => put(archive, b)));
      equal(results.filter((r) => r.status === "fulfilled").length, 1, "writers that succeeded");
      const winner = bodies[results.findIndex((r) => r.status === "fulfilled")] ?? "";
      await put(archive, winner);
      await reads(archive, winner, "the object");
    }),
    it("keeps keys apart", async (archive) => {
      const other = `${FEED}/archive/2026-12-31T00:00:00Z/r1.json`;
      await put(archive, '{"a":"1"}');
      await put(archive, '{"a":"2"}', other);
      await reads(archive, '{"a":"1"}', "the first object");
      await reads(archive, '{"a":"2"}', "the second object", other);
    }),
  ];
}
