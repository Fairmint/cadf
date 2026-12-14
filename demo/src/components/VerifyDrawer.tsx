import {
  Anchor,
  Button,
  Code,
  Collapse,
  Drawer,
  Group,
  Loader,
  Stack,
  Text,
  Timeline,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import type { ReactNode } from "react";
import { LEDGER_CHECK_URL, NO_CANTON_TEXT } from "../lib/canton";
import type { Step, StepStatus } from "../lib/session";

const COLOR: Record<StepStatus, string> = {
  pending: "gray",
  running: "indigo",
  ok: "success",
  warn: "warning",
  fail: "error",
  skipped: "gray",
};

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

/** A "Details" link that unfolds its children. */
function Folded({ children }: { children: ReactNode }) {
  const [opened, { toggle }] = useDisclosure(false);
  return (
    <>
      <Anchor component="button" size="xs" onClick={toggle} aria-expanded={opened}>
        {opened ? "Hide details" : "Details"}
      </Anchor>
      <Collapse expanded={opened}>
        <Stack gap={6} mt={6}>
          {children}
        </Stack>
      </Collapse>
    </>
  );
}

/** A step's HTTP requests and notes, folded away until asked for. */
function StepDetails({ step }: { step: Step }) {
  if (step.details.length === 0 && step.requests.length === 0) return null;
  return (
    <Folded>
      {step.requests.map((r, i) => (
        <Code key={`${r.url} ${String(i)}`}>
          GET {pathOf(r.url)} → {r.status ?? r.error ?? "network error"} · {r.ms} ms
        </Code>
      ))}
      {step.details.map((d, i) =>
        d.startsWith("{") ? (
          <Code key={`d${String(i)}`} block>
            {d}
          </Code>
        ) : (
          <Text key={`d${String(i)}`} size="xs" c="dimmed">
            {d}
          </Text>
        ),
      )}
    </Folded>
  );
}

/** The step this page leaves to the reader: checking the feed's head on the ledger. */
function LedgerStep({ onShowCode }: { onShowCode: () => void }) {
  return (
    <>
      <Text size="sm" c="dimmed">
        Not done by this page
      </Text>
      <Text size="xs" c="dimmed" mt={4}>
        {NO_CANTON_TEXT}
      </Text>
      <Group gap="md" mt={6}>
        <Anchor component="button" size="xs" onClick={onShowCode}>
          Show the code that checks it
        </Anchor>
        <Anchor href={LEDGER_CHECK_URL} size="xs">
          How to check on Canton
        </Anchor>
      </Group>
      <Folded>
        <Text size="xs" c="dimmed">
          In a feed with a history log one declaration stays active, the head, and its log commits
          to every snapshot. The publisher or an observer reads it with{" "}
          <Code>cadf validate --ledger</Code>. Any other party on Canton can check it through
          explicit disclosure with <Code>--ledger --disclosure</Code>, when the log serves the
          head's blob and template id. A feed that keeps every declaration active is checked one
          declaration at a time, the same two ways.
        </Text>
      </Folded>
    </>
  );
}

/** What the consumer did, step by step, with the controls to poll again. */
export function VerifyDrawer({
  opened,
  onClose,
  steps,
  busy,
  canPollAgain,
  onPollAgain,
  onRestart,
  onShowLedgerCode,
}: {
  opened: boolean;
  onClose: () => void;
  steps: readonly Step[];
  busy: boolean;
  canPollAgain: boolean;
  onPollAgain: () => void;
  onRestart: () => void;
  onShowLedgerCode: () => void;
}) {
  // The last step that finished: the timeline's line is drawn up to it.
  const done = steps.reduce(
    (last, s, i) => (s.status === "pending" || s.status === "running" ? last : i),
    -1,
  );
  return (
    <Drawer opened={opened} onClose={onClose} position="right" size="lg" title="Verification">
      <Text size="sm" c="dimmed">
        What every consumer does, run in your browser with <Code>@fairmint/cadf/consumer</Code>.
      </Text>
      <Group gap="xs" mt="md">
        <Button size="xs" onClick={onPollAgain} disabled={busy || !canPollAgain}>
          Poll again
        </Button>
        <Button size="xs" variant="default" onClick={onRestart} disabled={busy}>
          Start over
        </Button>
      </Group>
      <Timeline mt="xl" active={done} bulletSize={20} lineWidth={2}>
        {steps.map((step) => (
          <Timeline.Item
            key={step.id}
            title={step.title}
            color={COLOR[step.status]}
            bullet={step.status === "running" ? <Loader size={10} color="white" /> : null}
          >
            {step.summary ? (
              <Text size="sm" c="dimmed">
                {step.summary}
              </Text>
            ) : null}
            <StepDetails step={step} />
          </Timeline.Item>
        ))}
        {steps.length > 0 ? (
          <Timeline.Item title="Check on Canton" color="gray">
            <LedgerStep onShowCode={onShowLedgerCode} />
          </Timeline.Item>
        ) : null}
      </Timeline>
    </Drawer>
  );
}
