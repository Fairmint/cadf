/**
 * A React hook around `ConsumerSession`: a new consumer for each source and
 * feed id, its first poll started at once, and re-renders as its steps run.
 * For the sample source it also starts the sample feed, and runs the two
 * changes the page offers on it.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { openSample, type SampleChange, type SampleClient } from "./sample";
import { ConsumerSession, type RunMode, type Step } from "./session";
import type { Source } from "./source";

/** A consumer and, for the sample source, the feed it reads. */
interface Connection {
  readonly session: ConsumerSession;
  readonly sample: SampleClient | null;
}

/** What a button on the sample feed did, and the value the reader holds after checking it. */
export interface SampleOutcome extends SampleChange {
  readonly shown: string | null;
  /** Altered copies the reader holds as rejected, from this change or an earlier one. */
  readonly rejected: number;
}

/** `change` with what `session` holds after reading it: never what it should hold. */
export function sampleOutcome(change: SampleChange, { store }: ConsumerSession): SampleOutcome {
  const held = store
    .effective()
    .find(({ item }) => item.metric === change.metric && item.as_of.startsWith(change.date));
  return { ...change, shown: held?.item.value ?? null, rejected: store.rejected().length };
}

export function useConsumer({ kind, baseUrl }: Source, feedId: string | null) {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [steps, setSteps] = useState<readonly Step[]>([]);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SampleOutcome | null>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The current connection: a run of a replaced one stops updating the page.
  const current = useRef<Connection | null>(null);

  /** Runs `mode`, after `change` on the sample feed if one is given. */
  const runOn = useCallback(
    async (
      target: Connection,
      mode: RunMode,
      change?: (sample: SampleClient) => Promise<SampleChange>,
    ) => {
      setBusy(true);
      // A sample that no longer answers fails the run that follows, which says so.
      const made = change && target.sample ? await change(target.sample).catch(() => null) : null;
      await target.session.run(mode, (next) => {
        if (current.current === target) setSteps(next);
      });
      if (current.current !== target) return;
      if (made) setOutcome(sampleOutcome(made, target.session));
      setBusy(false);
      rerender();
    },
    [],
  );

  const disconnect = useCallback(() => {
    current.current?.sample?.stop();
    current.current = null;
  }, []);

  /** A new consumer; on the sample source, over a new sample feed. */
  const restart = useCallback(() => {
    disconnect();
    const sample = kind === "sample" ? openSample() : null;
    const next =
      baseUrl === ""
        ? null
        : { session: new ConsumerSession(baseUrl, feedId, sample?.fetch), sample };
    current.current = next;
    setConnection(next);
    setSteps([]);
    setOutcome(null);
    setBusy(false);
    if (next) void runOn(next, "first");
  }, [kind, baseUrl, feedId, runOn, disconnect]);

  useEffect(() => {
    restart();
    return disconnect;
  }, [restart, disconnect]);

  const run = (mode: RunMode) => {
    if (connection) void runOn(connection, mode);
  };
  /** Alters the newest item, then reads the feed again from its start, where the item is. */
  const tamper = () => {
    if (connection) void runOn(connection, "replay", (sample) => sample.tamper());
  };
  /** Publishes a correction, then polls as a consumer does the next time. */
  const correct = () => {
    if (connection) void runOn(connection, "again", (sample) => sample.correct());
  };
  return {
    session: connection?.session ?? null,
    steps,
    busy,
    outcome,
    run,
    restart,
    tamper,
    correct,
  };
}
