import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { ChecklistPanel } from "./components/ChecklistPanel";
import { FeedList, FeedPicker } from "./components/FeedPicker";
import { IntegratePanel } from "./components/IntegratePanel";
import { ReportsPanel } from "./components/ReportsPanel";
import { RunPanel } from "./components/RunPanel";
import { Callout } from "./components/ui";
import { LEDGER_HASH, NO_CANTON_TEXT, NO_CANTON_TITLE } from "./lib/canton";
import { ConsumerSession, type RunMode, type Step } from "./lib/session";
import {
  baseUrlProblem,
  DEVNET_BASE_URL,
  normalizeBaseUrl,
  type Source,
  type SourceKind,
  searchFor,
  sourceFromParam,
} from "./lib/source";
import { TABS, type TabId, tabFromHash } from "./lib/tabs";

function initial() {
  const params = new URLSearchParams(window.location.search);
  const { draft, ...source } = sourceFromParam(params.get("feed"));
  return { source: source as Source, draft, feedId: params.get("feed_id") };
}

export function App() {
  const [{ source, draft: loadedDraft, feedId }, setSelection] = useState(initial);
  const [draft, setDraft] = useState(loadedDraft);
  const [tab, setTab] = useState<TabId>(() => tabFromHash(window.location.hash) ?? "run");
  const [session, setSession] = useState<ConsumerSession | null>(null);
  const [steps, setSteps] = useState<readonly Step[]>([]);
  const [activeMode, setActiveMode] = useState<RunMode | null>(null);
  const [, setVersion] = useState(0);
  const sessionRef = useRef<ConsumerSession | null>(null);
  const [ledgerFocus, setLedgerFocus] = useState(0);
  const tabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});

  const run = useCallback(async (target: ConsumerSession, mode: RunMode) => {
    setActiveMode(mode);
    await target.run(mode, (next) => {
      if (sessionRef.current === target) setSteps(next);
    });
    if (sessionRef.current === target) {
      setActiveMode(null);
      setVersion((v) => v + 1);
    }
  }, []);

  const start = useCallback(
    (baseUrl: string, feed: string | null) => {
      if (baseUrl === "" || baseUrlProblem(baseUrl) !== null) {
        sessionRef.current = null;
        setSession(null);
        setSteps([]);
        setActiveMode(null);
        return;
      }
      const next = new ConsumerSession(baseUrl, feed);
      sessionRef.current = next;
      setSession(next);
      setSteps([]);
      void run(next, "first");
    },
    [run],
  );

  // A new publisher or feed: write it to the URL and start a new consumer.
  useEffect(() => {
    const search = searchFor(window.location.search, source, loadedDraft, feedId);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${search}${window.location.hash}`,
    );
    start(source.baseUrl, feedId);
  }, [source, loadedDraft, feedId, start]);

  useEffect(() => {
    // Only a hash that names a tab switches tabs: a snapshot anchor (#snapshot-…) keeps the
    // current tab, so following it scrolls to the snapshot instead of unmounting it.
    // The header notice's #check-on-canton opens the checklist tab and brings its on-ledger
    // step into view: the tab panel sits below the fold, so switching tabs alone shows no change.
    // The hash is then rewritten to #checklist, so following the link again fires hashchange.
    const onHash = () => {
      if (window.location.hash === `#${LEDGER_HASH}`) {
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}#checklist`,
        );
        setTab("checklist");
        setLedgerFocus((n) => n + 1);
        return;
      }
      const named = tabFromHash(window.location.hash);
      if (named !== null) setTab(named);
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    if (ledgerFocus === 0) return;
    const heading = document.getElementById("ledger-title");
    heading?.scrollIntoView({ block: "start" });
    heading?.focus({ preventScroll: true });
  }, [ledgerFocus]);

  const selectTab = (id: TabId, focus = false) => {
    setTab(id);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${window.location.search}#${id}`,
    );
    if (focus) tabRefs.current[id]?.focus();
  };

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const keys: Record<string, number> = {
      ArrowRight: (i + 1) % TABS.length,
      ArrowLeft: (i - 1 + TABS.length) % TABS.length,
      Home: 0,
      End: TABS.length - 1,
    };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const t = TABS[next];
    if (t) selectTab(t.id, true);
  };

  const pick = (kind: SourceKind) => {
    if (kind === "devnet")
      setSelection({ source: { kind, baseUrl: DEVNET_BASE_URL }, draft, feedId: null });
    else if (kind === "mainnet")
      setSelection({ source: { kind, baseUrl: "" }, draft, feedId: null });
    else {
      const url = normalizeBaseUrl(draft);
      setSelection({
        source: { kind, baseUrl: baseUrlProblem(url) === null ? url : "" },
        draft,
        feedId: null,
      });
    }
  };

  const load = () => {
    const url = normalizeBaseUrl(draft);
    if (baseUrlProblem(url) !== null) return;
    if (url === source.baseUrl && session) {
      start(url, feedId);
      return;
    }
    setSelection({
      source: { kind: url === DEVNET_BASE_URL ? "devnet" : "custom", baseUrl: url },
      draft,
      feedId: null,
    });
  };

  const selectFeed = (id: string) => setSelection({ source, draft, feedId: id });

  const discovery = session?.discovery ?? null;
  const feeds = discovery?.document.feeds ?? [];
  const feed = session?.feed ?? null;
  const lastRun = session?.runs.at(-1);
  const effectiveIds = session?.effectiveIds() ?? new Set<string>();
  const replacedBy = new Map<string, string>();
  for (const r of session?.records ?? []) {
    const id = r.raw.item_id;
    if (typeof id !== "string") continue;
    const by = session?.store.replacementsOf(id)[0];
    if (by) replacedBy.set(id, by);
  }
  const baseUrl = source.baseUrl || (source.kind === "devnet" ? DEVNET_BASE_URL : "");
  const codeBase = baseUrl || "https://feed.example.com";

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header">
        <div className="wrap">
          <p className="eyebrow">Canton Asset Data Feed</p>
          <h1>What a CADF consumer does</h1>
          <p className="lead">
            A CADF feed publishes signed aggregate metrics about assets on Canton, each committed in
            a Merkle root that is anchored on the ledger. This page pulls a public feed, verifies
            every item and stores it, live in your browser, with the{" "}
            <code>@fairmint/cadf/consumer</code> library. Then it shows the code to do the same.
          </p>
          <Callout tone="warn" title={NO_CANTON_TITLE} note>
            {NO_CANTON_TEXT} To confirm that, run an on-ledger check (see{" "}
            <a href={`#${LEDGER_HASH}`}>Check on Canton</a>
            ).
          </Callout>
          <nav aria-label="Specification" className="header-links">
            <a href="https://github.com/Fairmint/cadf/blob/main/spec/SPEC.md">Specification</a>
            <a href="https://github.com/Fairmint/cadf/blob/main/spec/VERIFY.md">Verifying</a>
            <a href="https://github.com/Fairmint/cadf/blob/main/docs/consuming.md">
              Consuming guide
            </a>
            <a href="https://github.com/Fairmint/cadf">Source</a>
          </nav>
        </div>
      </header>
      <main id="main" className="wrap stack">
        <FeedPicker
          source={source}
          draft={draft}
          busy={activeMode !== null}
          onPick={pick}
          onDraft={setDraft}
          onLoad={load}
        />
        {source.kind === "mainnet" ? (
          <Callout tone="info" title="MainNet is not live yet">
            No MainNet feed has been published. Pick DevNet to see a live feed, or enter any
            publisher's base URL.
          </Callout>
        ) : null}
        {feeds.length > 0 ? (
          <FeedList feeds={feeds} selected={feed?.feed_id ?? feedId} onSelect={selectFeed} />
        ) : null}
        {lastRun?.outcome === "fail" && activeMode === null ? (
          <Callout tone="fail" title="The consumer stopped">
            {lastRun.steps.find((s) => s.status === "fail")?.summary}
          </Callout>
        ) : null}
        <div className="tabs" role="tablist" aria-label="Sections" onKeyDown={onTabKey}>
          {TABS.map((t) => (
            <button
              key={t.id}
              ref={(el) => {
                tabRefs.current[t.id] = el;
              }}
              type="button"
              role="tab"
              id={`tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`panel-${t.id}`}
              tabIndex={tab === t.id ? 0 : -1}
              className="tab"
              onClick={() => selectTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        {TABS.map((t) => (
          <section
            key={t.id}
            id={`panel-${t.id}`}
            role="tabpanel"
            aria-labelledby={`tab-${t.id}`}
            hidden={tab !== t.id}
            className="panel"
          >
            {tab !== t.id ? null : t.id === "run" ? (
              <RunPanel
                steps={steps}
                runs={session?.runs ?? []}
                activeMode={activeMode}
                canPollAgain={(session?.state ?? null) !== null}
                onRun={(mode) => {
                  if (session) void run(session, mode);
                }}
                onReset={() => start(source.baseUrl, feedId)}
              />
            ) : t.id === "reports" ? (
              <ReportsPanel
                discovery={discovery}
                feed={feed}
                records={session?.records ?? []}
                archives={session?.archives ?? new Map()}
                methodologies={session?.methodologyDocs ?? new Map()}
                effectiveIds={effectiveIds}
                replacedBy={replacedBy}
              />
            ) : t.id === "integrate" ? (
              <IntegratePanel baseUrl={codeBase} feedId={feed?.feed_id ?? feedId} />
            ) : (
              <ChecklistPanel baseUrl={codeBase} />
            )}
          </section>
        ))}
      </main>
      <footer className="site-footer">
        <div className="wrap">
          <p>
            Everything on this page is read by your browser from the publisher's public routes.
            Nothing is sent anywhere else, and nothing is stored once you close the tab.
          </p>
          <p>
            CADF is an open standard (Apache-2.0) by Fairmint. Source:{" "}
            <a href="https://github.com/Fairmint/cadf/tree/main/demo">Fairmint/cadf/demo</a>.
          </p>
        </div>
      </footer>
    </>
  );
}
