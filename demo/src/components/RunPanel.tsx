import { runFinishedLine } from "../lib/canton";
import type { RunMode, RunSummary, Step, StepStatus } from "../lib/session";
import { Badge, type Tone } from "./ui";

const STATUS: Record<StepStatus, { tone: Tone; word: string; icon: string }> = {
  pending: { tone: "muted", word: "waiting", icon: "○" },
  running: { tone: "info", word: "running", icon: "◌" },
  ok: { tone: "ok", word: "done", icon: "✓" },
  warn: { tone: "warn", word: "attention", icon: "!" },
  fail: { tone: "fail", word: "failed", icon: "✗" },
  skipped: { tone: "muted", word: "skipped", icon: "–" },
};

const MODE_WORDS: Record<RunMode, string> = {
  first: "First poll, from start",
  again: "Poll again, from the stored cursor",
  replay: "Read from start into the same store",
};

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

function StepItem({ step, index }: { readonly step: Step; readonly index: number }) {
  const s = STATUS[step.status];
  const hasMore = step.details.length > 0 || step.requests.length > 0;
  return (
    <li className={`step step-${step.status}`} data-step={step.id} data-status={step.status}>
      <span className={`step-marker marker-${s.tone}`} aria-hidden="true">
        {step.status === "running" ? <span className="spinner" /> : s.icon}
      </span>
      <div className="step-body">
        <div className="step-head">
          <h3>
            <span className="step-number">{index + 1}.</span> {step.title}
          </h3>
          <Badge tone={s.tone}>{s.word}</Badge>
        </div>
        {step.summary ? <p className="step-summary">{step.summary}</p> : null}
        {hasMore ? (
          <details className="step-details">
            <summary>
              Details
              {step.requests.length > 0
                ? ` and ${step.requests.length} HTTP request${step.requests.length === 1 ? "" : "s"}`
                : ""}
            </summary>
            {step.requests.length > 0 ? (
              <ul className="requests">
                {step.requests.map((r, i) => (
                  <li key={`${r.url}-${String(i)}`}>
                    <code className="request-line">
                      <span className="request-method">GET</span> {pathOf(r.url)}
                    </code>
                    <span className="request-meta">
                      {r.conditional ? <Badge tone="info">If-None-Match</Badge> : null}
                      <Badge
                        tone={r.status === 200 || r.status === 304 ? "ok" : "fail"}
                        {...(r.error ? { title: r.error } : {})}
                      >
                        {r.status ?? "network error"}
                      </Badge>
                      <span className="muted">{r.ms} ms</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {step.details.map((d, i) =>
              d.startsWith("{") ? (
                <pre key={`d${String(i)}`} className="detail-json">
                  {d}
                </pre>
              ) : (
                <p key={`d${String(i)}`} className="detail-line">
                  {d}
                </p>
              ),
            )}
          </details>
        ) : null}
      </div>
    </li>
  );
}

export function RunPanel({
  steps,
  runs,
  activeMode,
  canPollAgain,
  onRun,
  onReset,
}: {
  readonly steps: readonly Step[];
  readonly runs: readonly RunSummary[];
  /** The mode of the run in progress; null when none is. */
  readonly activeMode: RunMode | null;
  readonly canPollAgain: boolean;
  readonly onRun: (mode: RunMode) => void;
  readonly onReset: () => void;
}) {
  const current = runs.at(-1);
  const busy = activeMode !== null;
  const live = busy ? (steps.find((s) => s.status === "running")?.title ?? "Running") : null;
  return (
    <div className="stack">
      <p className="lead">
        This is what a consumer does on every poll, run live by your browser against the publisher
        you picked, with <code>@fairmint/cadf/consumer</code>. Open a step to see each HTTP request
        it made.
      </p>
      <div className="toolbar">
        <button
          type="button"
          className="button"
          disabled={busy || !canPollAgain}
          onClick={() => onRun("again")}
        >
          Poll again from the stored cursor
        </button>
        <button
          type="button"
          className="button button-secondary"
          disabled={busy || !canPollAgain}
          onClick={() => onRun("replay")}
        >
          Read from start again (dedupe)
        </button>
        <button type="button" className="button button-secondary" disabled={busy} onClick={onReset}>
          Start over
        </button>
      </div>
      <p className="visually-hidden" aria-live="polite">
        {live ?? (current ? runFinishedLine(current.run, current.outcome) : "")}
      </p>
      {activeMode !== null || current ? (
        <h3 className="run-title">
          Run {activeMode !== null ? runs.length + 1 : current?.run}:{" "}
          {MODE_WORDS[activeMode ?? current?.mode ?? "first"]}
        </h3>
      ) : null}
      {steps.length > 0 ? (
        <ol className="steps">
          {steps.map((step, i) => (
            <StepItem key={step.id} step={step} index={i} />
          ))}
        </ol>
      ) : (
        <p className="muted">Pick a publisher to start.</p>
      )}
      {!busy && current ? (
        <p className="small muted run-outcome">{runFinishedLine(current.run, current.outcome)}</p>
      ) : null}
      {runs.length > 1 ? (
        <section aria-labelledby="history-title" className="history">
          <h3 id="history-title">Earlier runs in this session</h3>
          <ol>
            {runs.slice(0, -1).map((r) => (
              <li key={r.run}>
                Run {r.run} ({MODE_WORDS[r.mode].toLowerCase()}): {r.counts.received} received,{" "}
                {r.counts.added} added, {r.counts.replays} replays skipped, {r.counts.conflicts}{" "}
                conflicts
                {r.counts.rechecked > 0
                  ? `, ${r.counts.rechecked} held re-checked (${r.counts.upgraded} now verified)`
                  : ""}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
