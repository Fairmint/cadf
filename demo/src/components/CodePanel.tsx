import { Button, Code, CopyButton, Group, SegmentedControl, Stack, Text } from "@mantine/core";
import { useState } from "react";
import { browserSnippet, cliCommands, nodeConsumerScript } from "../lib/snippets";

const OPTIONS = {
  node: { label: "Node.js", code: nodeConsumerScript },
  browser: { label: "Browser", code: browserSnippet },
  cli: { label: "Command line", code: cliCommands },
} as const;
type Option = keyof typeof OPTIONS;

/** The code to consume this feed yourself, one snippet at a time. */
export function CodePanel({ baseUrl, feedId }: { baseUrl: string; feedId: string | null }) {
  const [option, setOption] = useState<Option>("node");
  const source = OPTIONS[option].code(baseUrl, feedId);
  return (
    <Stack gap="md">
      <Group justify="space-between">
        <SegmentedControl
          value={option}
          onChange={(value) => setOption(value as Option)}
          data={Object.entries(OPTIONS).map(([value, o]) => ({ value, label: o.label }))}
        />
        <CopyButton value={source}>
          {({ copied, copy }) => (
            <Button size="xs" variant="default" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </Button>
          )}
        </CopyButton>
      </Group>
      {/* Focusable, so a keyboard can scroll it; a region, so its label is read. */}
      <Code block mah={560} tabIndex={0} role="region" aria-label={`${OPTIONS[option].label} code`}>
        {source}
      </Code>
      <Text size="sm" c="dimmed">
        Install with <Code>npm install @fairmint/cadf</Code> (restricted for now; access on
        request).
      </Text>
    </Stack>
  );
}
