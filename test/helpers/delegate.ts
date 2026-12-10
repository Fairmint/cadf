/**
 * Delegating adapters for tests that wrap a store or ledger to inject a
 * fault in one method: the methods the test does not touch pass through.
 */
import type { LedgerClient, Store } from "../../src/publisher/index.js";

type LogMethods = Pick<
  Store,
  "appendLog" | "loadLog" | "markArchived" | "saveObserverChange" | "anchoredSnapshots"
>;

/** The store's log methods, passed through to `store`. */
export function logMethodsOf(store: Store): LogMethods {
  return {
    appendLog: (f, from, keys) => store.appendLog(f, from, keys),
    loadLog: (f) => store.loadLog(f),
    markArchived: (f, ids) => store.markArchived(f, ids),
    saveObserverChange: (f, i, replaced, change) =>
      store.saveObserverChange(f, i, replaced, change),
    anchoredSnapshots: (f) => store.anchoredSnapshots(f),
  };
}

/** `ledger` with the given methods replaced. */
export function ledgerWith(ledger: LedgerClient, overrides: Partial<LedgerClient>): LedgerClient {
  return {
    createDeclaration: (args, id) => ledger.createDeclaration(args, id),
    advanceDeclaration: (current, next, id) => ledger.advanceDeclaration(current, next, id),
    changeObservers: (current, declaration, observers, id) =>
      ledger.changeObservers(current, declaration, observers, id),
    archiveDeclaration: (cid, id) => ledger.archiveDeclaration(cid, id),
    activeDeclarations: (f) => ledger.activeDeclarations(f),
    ...overrides,
  };
}

/** `store` with the given methods replaced. */
export function storeWith(store: Store, overrides: Partial<Store>): Store {
  return {
    openSnapshot: (k, s) => store.openSnapshot(k, s),
    loadSnapshot: (k) => store.loadSnapshot(k),
    saveStep: (k, s, o) => store.saveStep(k, s, o),
    loadPreviousRelease: (f, m, d) => store.loadPreviousRelease(f, m, d),
    discardCompute: (k) => store.discardCompute(k),
    latestDecidedDate: (f) => store.latestDecidedDate(f),
    loadMetricValue: (f, m, d) => store.loadMetricValue(f, m, d),
    ...logMethodsOf(store),
    ...overrides,
  };
}
