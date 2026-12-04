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
import type { RunMode, Step, StepStatus } from "../lib/session";

const COLOR: Record<StepStatus, string> = {
  pending: "gray",
  running: "indigo",
  ok: "teal",
  warn: "yellow",
  fail: "red",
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

/** A step's HTTP requests and notes, folded away until asked for. */
function StepDetails({ step }: { step: Step }) {
  const [opened, { toggle }] = useDisclosure(false);
  if (step.details.length === 0 && step.requests.length === 0) return null;
  return (
    <>
      <Anchor component="button" size="xs" onClick={toggle}>
        {opened ? "Hide details" : "Details"}
      </Anchor>
      <Collapse expanded={opened}>
        <Stack gap={6} mt={6}>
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
        </Stack>
      </Collapse>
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
  onRun,
  onRestart,
}: {
  opened: boolean;
  onClose: () => void;
  steps: readonly Step[];
  busy: boolean;
  canPollAgain: boolean;
  onRun: (mode: RunMode) => void;
  onRestart: () => void;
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
        <Button size="xs" onClick={() => onRun("again")} disabled={busy || !canPollAgain}>
          Poll again
        </Button>
        <Button
          size="xs"
          variant="default"
          onClick={() => onRun("replay")}
          disabled={busy || !canPollAgain}
        >
          Re-read from start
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
            <Text size="sm" c="dimmed">
              {step.summary || step.status}
            </Text>
            <StepDetails step={step} />
          </Timeline.Item>
        ))}
      </Timeline>
    </Drawer>
  );
}
