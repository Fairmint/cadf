import { Alert, Button, Group, Paper, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import type { ReactNode } from "react";
import { formatValueInstant } from "../lib/format";
import type { SampleOutcome } from "../lib/useConsumer";

/** A button with one sentence on what it does. */
function Action({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Stack gap={6} align="flex-start">
      <Button
        size="xs"
        variant="default"
        // Not `disabled`: the button keeps keyboard focus while its change runs.
        aria-disabled={disabled}
        data-disabled={disabled}
        onClick={() => {
          if (!disabled) onClick();
        }}
      >
        {label}
      </Button>
      <Text size="sm" c="dimmed">
        {children}
      </Text>
    </Stack>
  );
}

/** What happened, in the numbers the reader now holds. */
function Outcome({
  outcome,
  name,
  onShowSteps,
  onShowItem,
}: {
  outcome: SampleOutcome;
  name: string;
  onShowSteps: () => void;
  onShowItem: () => void;
}) {
  const { before, after, shown } = outcome;
  const which = `${name} on ${formatValueInstant(outcome.asOf)}`;
  return outcome.kind === "tampered" ? (
    <Alert color="red" title="Altered item rejected">
      The server now serves {after} for {which}, but the publisher signed {before}. The signature no
      longer fits, so the altered item is not used and the page still shows {shown ?? "no value"}.
      <Group mt="sm">
        <Button size="xs" variant="default" onClick={onShowSteps}>
          See the failed check
        </Button>
      </Group>
    </Alert>
  ) : (
    <Alert color="teal" title="Correction applied">
      {which} was {before} and is now {shown ?? "not usable"}. The new item is signed and names the
      one it replaces, which stays in the feed.
      {outcome.rejected > 0 ? " The altered item from before stays rejected." : null}
      <Group mt="sm">
        <Button size="xs" variant="default" onClick={onShowItem}>
          See both items
        </Button>
      </Group>
    </Alert>
  );
}

/** The sample feed's controls: break it, correct it, start again. */
export function SamplePanel({
  busy,
  outcome,
  name,
  onTamper,
  onCorrect,
  onReset,
  onShowSteps,
  onShowItem,
}: {
  busy: boolean;
  outcome: SampleOutcome | null;
  /** The metric the buttons act on, as its card names it. */
  name: string;
  onTamper: () => void;
  onCorrect: () => void;
  onReset: () => void;
  onShowSteps: () => void;
  onShowItem: () => void;
}) {
  return (
    <Paper component="section" aria-labelledby="try-it" withBorder p="lg" radius="md" mb="lg">
      <Group justify="space-between" mb="md">
        <Title order={3} id="try-it" fz="md">
          Try it on “{name}”
        </Title>
        <Button
          size="compact-xs"
          variant="subtle"
          color="gray"
          aria-disabled={busy}
          data-disabled={busy}
          onClick={() => {
            if (!busy) onReset();
          }}
        >
          Reset the sample
        </Button>
      </Group>
      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Action
          label="Tamper with an item"
          disabled={busy || outcome?.kind === "tampered"}
          onClick={onTamper}
        >
          A hacked server changes the latest number after the publisher signed it.
        </Action>
        <Action
          label="Publish a correction"
          disabled={busy || outcome?.kind === "corrected"}
          onClick={onCorrect}
        >
          The publisher signs a new number for the same date, to fix a mistake.
        </Action>
      </SimpleGrid>
      {/* Always there, so a screen reader announces what appears in it. */}
      <div aria-live="polite">
        {outcome ? (
          <Stack mt="md">
            <Outcome
              outcome={outcome}
              name={name}
              onShowSteps={onShowSteps}
              onShowItem={onShowItem}
            />
          </Stack>
        ) : null}
      </div>
    </Paper>
  );
}
