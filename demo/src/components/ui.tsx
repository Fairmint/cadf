import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { shorten } from "../lib/format";

export type Tone = "ok" | "warn" | "fail" | "info" | "muted";

/** A small label. The text always says the state; the colour only repeats it. */
export function Badge({
  tone,
  children,
  title,
}: {
  readonly tone: Tone;
  readonly children: ReactNode;
  readonly title?: string;
}) {
  return (
    <span className={`badge badge-${tone}`} title={title}>
      {children}
    </span>
  );
}

const CHECK_TONE = { pass: "ok", fail: "fail", skipped: "muted" } as const;
const CHECK_WORD = { pass: "pass", fail: "FAIL", skipped: "not checked" } as const;

/** One verification check, with its problems as the tooltip and in the accessible name. */
export function CheckBadge({
  label,
  status,
  problems = [],
}: {
  readonly label: string;
  readonly status: "pass" | "fail" | "skipped";
  readonly problems?: readonly string[];
}) {
  const detail = problems.length > 0 ? problems.join("; ") : undefined;
  return (
    <span
      className={`badge badge-${CHECK_TONE[status]}`}
      title={detail ?? `${label}: ${CHECK_WORD[status]}`}
      data-check={label}
      data-status={status}
    >
      <span aria-hidden="true">{status === "pass" ? "✓ " : status === "fail" ? "✗ " : "– "}</span>
      {label}
      <span className={status === "pass" ? "visually-hidden" : undefined}>
        : {CHECK_WORD[status]}
      </span>
      {detail ? <span className="visually-hidden"> ({detail})</span> : null}
    </span>
  );
}

function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    });
  };
  return [copied, copy];
}

/** A code block with a copy button. */
export function CodeBlock({
  code,
  label,
  language,
}: {
  readonly code: string;
  readonly label: string;
  readonly language: string;
}) {
  const [copied, copy] = useCopy();
  return (
    <figure className="code">
      <figcaption>
        <span>{label}</span>
        <button type="button" className="button button-small" onClick={() => copy(code)}>
          {copied ? "Copied" : "Copy"}
          <span className="visually-hidden"> {label}</span>
        </button>
      </figcaption>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a code block that scrolls must be reachable by keyboard */}
      <pre tabIndex={0}>
        <code data-language={language}>{code}</code>
      </pre>
    </figure>
  );
}

/** A long id or hash, shortened, with the full value on hover and for screen readers. */
export function Hash({ value, keep = 10 }: { readonly value: string; readonly keep?: number }) {
  const short = shorten(value, keep);
  return (
    <code className="hash" title={value}>
      {short === value ? (
        value
      ) : (
        <>
          <span aria-hidden="true">{short}</span>
          <span className="visually-hidden">{value}</span>
        </>
      )}
    </code>
  );
}

/** The pieces of a long key or id, each ending after a separator (`_ . : / , = -`). */
export function breakPoints(value: string): string[] {
  return value.match(/[^_.:/,=-]*(?:[_.:/,=-]+|$)/g)?.filter((part) => part !== "") ?? [value];
}

/**
 * A long key or id that wraps after its separators (a line break opportunity
 * after each `_`, `.`, `:` and the like) instead of inside a word, with the
 * full text as its tooltip. The text itself is unchanged: it copies as it is.
 */
export function Breakable({
  value,
  className,
}: {
  readonly value: string;
  readonly className?: string;
}) {
  const parts = breakPoints(value);
  let start = 0;
  const pieces = parts.map((text) => {
    const piece = { text, start };
    start += text.length;
    return piece;
  });
  return (
    <code className={className ? `breakable ${className}` : "breakable"} title={value}>
      {pieces.map((piece) => (
        <Fragment key={piece.start}>
          {piece.text}
          {piece.start + piece.text.length < value.length ? <wbr /> : null}
        </Fragment>
      ))}
    </code>
  );
}

/** A label above a value, for fact grids. */
export function Fact({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Callout({
  tone,
  title,
  children,
  note = false,
}: {
  readonly tone: Tone;
  readonly title: string;
  readonly children?: ReactNode;
  /** A standing notice (role="note") rather than a result. */
  readonly note?: boolean;
}) {
  return (
    <div
      className={`callout callout-${tone}`}
      role={tone === "fail" ? "alert" : note ? "note" : undefined}
    >
      <p className="callout-title">{title}</p>
      {children ? <div className="callout-body">{children}</div> : null}
    </div>
  );
}
