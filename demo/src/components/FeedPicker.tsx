import type { DiscoveryFeed } from "@fairmint/cadf/consumer";
import { type FormEvent, useId } from "react";
import { baseUrlProblem, PRESETS, type Source, type SourceKind } from "../lib/source";

export function FeedPicker({
  source,
  draft,
  busy,
  onPick,
  onDraft,
  onLoad,
}: {
  readonly source: Source;
  readonly draft: string;
  readonly busy: boolean;
  readonly onPick: (kind: SourceKind) => void;
  readonly onDraft: (value: string) => void;
  readonly onLoad: () => void;
}) {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const problem = source.kind === "custom" && draft.trim() !== "" ? baseUrlProblem(draft) : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onLoad();
  };
  return (
    <section className="card picker" aria-labelledby="picker-title">
      <h2 id="picker-title" className="card-title">
        Publisher
      </h2>
      <fieldset className="segmented">
        <legend className="visually-hidden">Which publisher to read</legend>
        {PRESETS.map((p) => (
          <label key={p.kind} className="segment">
            <input
              type="radio"
              name="source"
              value={p.kind}
              checked={source.kind === p.kind}
              onChange={() => onPick(p.kind)}
            />
            <span>
              {p.label}
              {p.baseUrl === null ? <small className="segment-note">{p.note}</small> : null}
            </span>
          </label>
        ))}
        <label className="segment">
          <input
            type="radio"
            name="source"
            value="custom"
            checked={source.kind === "custom"}
            onChange={() => onPick("custom")}
          />
          <span>Custom URL</span>
        </label>
      </fieldset>
      {source.kind === "custom" ? (
        <form className="url-form" onSubmit={submit} noValidate>
          <label htmlFor={inputId}>Publisher base URL</label>
          <div className="url-row">
            <input
              id={inputId}
              type="url"
              inputMode="url"
              autoComplete="url"
              spellCheck={false}
              placeholder="https://feed.example.com/cadf"
              value={draft}
              aria-invalid={problem !== null}
              aria-describedby={problem !== null ? `${hintId} ${errorId}` : hintId}
              onChange={(e) => onDraft(e.currentTarget.value)}
            />
            <button
              type="submit"
              className="button"
              disabled={busy || draft.trim() === "" || problem !== null}
            >
              Load
            </button>
          </div>
          <p id={hintId} className="hint">
            The URL its <code>/.well-known/canton-asset-feed.json</code> is served under. The
            publisher must allow cross-origin reads for a browser to fetch it.
          </p>
          {problem !== null ? (
            <p id={errorId} className="field-error">
              {problem}
            </p>
          ) : null}
        </form>
      ) : source.kind === "mainnet" ? (
        <p className="hint">
          No MainNet feed is published yet. This page will read it from discovery once it is live.
        </p>
      ) : (
        <p className="hint">
          Base URL <code>{source.baseUrl}</code>. Everything below starts from its discovery
          document.
        </p>
      )}
    </section>
  );
}

/** The feeds the publisher's discovery lists; pick one when there are several. */
export function FeedList({
  feeds,
  selected,
  onSelect,
}: {
  readonly feeds: readonly DiscoveryFeed[];
  readonly selected: string | null;
  readonly onSelect: (feedId: string) => void;
}) {
  return (
    <section className="card" aria-labelledby="feeds-title">
      <h2 id="feeds-title" className="card-title">
        Feeds this publisher lists
      </h2>
      <p className="hint">
        From the discovery document. A publisher may serve several feeds under one base URL; a
        consumer follows one by its <code>feed_id</code>.
      </p>
      <fieldset className="feed-list">
        <legend className="visually-hidden">Feed to follow</legend>
        {feeds.map((f) => (
          <label key={f.feed_id} className="feed-option">
            <input
              type="radio"
              name="feed"
              value={f.feed_id}
              checked={selected === f.feed_id}
              onChange={() => onSelect(f.feed_id)}
            />
            <span>
              <strong>{f.title}</strong> <code>{f.feed_id}</code>
              <small>
                {f.mode} mode ·{" "}
                {f.anchored ? "declares Canton anchors (not checked here)" : "no anchors"} ·{" "}
                {f.profiles.join(", ")}
              </small>
            </span>
          </label>
        ))}
      </fieldset>
    </section>
  );
}
