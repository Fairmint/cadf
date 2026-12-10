/**
 * A React hook around `ConsumerSession`: a new consumer for each base URL and
 * feed id, its first poll started at once, and re-renders as its steps run.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { ConsumerSession, type RunMode, type Step } from "./session";

export function useConsumer(baseUrl: string, feedId: string | null) {
  const [session, setSession] = useState<ConsumerSession | null>(null);
  const [steps, setSteps] = useState<readonly Step[]>([]);
  const [busy, setBusy] = useState(false);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The current session: a run of a replaced one stops updating the page.
  const current = useRef<ConsumerSession | null>(null);

  const runOn = useCallback(async (target: ConsumerSession, mode: RunMode) => {
    setBusy(true);
    await target.run(mode, (next) => {
      if (current.current === target) setSteps(next);
    });
    if (current.current === target) {
      setBusy(false);
      rerender();
    }
  }, []);

  const restart = useCallback(() => {
    const next = baseUrl === "" ? null : new ConsumerSession(baseUrl, feedId);
    current.current = next;
    setSession(next);
    setSteps([]);
    setBusy(false);
    if (next) void runOn(next, "first");
  }, [baseUrl, feedId, runOn]);

  useEffect(restart, [restart]);

  const run = (mode: RunMode) => {
    if (session) void runOn(session, mode);
  };
  return { session, steps, busy, run, restart };
}
