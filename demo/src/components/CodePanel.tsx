import {
  Anchor,
  Box,
  Button,
  Code,
  CopyButton,
  SegmentedControl,
  Stack,
  Text,
} from "@mantine/core";
import { useState } from "react";
import { browserSnippet, cliCommands, nodeConsumerScript } from "../lib/snippets";

const CONSUMING = "https://github.com/Fairmint/cadf/blob/main/docs/consuming.md";

const OPTIONS = {
  node: {
    label: "Node.js",
    note: "A complete consumer to run once a day. It keeps its cursor in a file and appends each verified item to a JSONL file.",
    code: nodeConsumerScript,
  },
  browser: {
    label: "Browser",
    note: "The same steps in one syncFeed call, with its state in localStorage. Each run re-checks copies that failed earlier.",
    code: browserSnippet,
  },
  cli: {
    label: "Command line",
    note: "Check a whole feed; exits 0 when every item passes. --ledger also checks each declaration on Canton, which this page does not do.",
    code: cliCommands,
  },
} as const;
type Option = keyof typeof OPTIONS;

export function CodePanel({ baseUrl, feedId }: { baseUrl: string; feedId: string | null }) {
  const [option, setOption] = useState<Option>("node");
  const { note, code } = OPTIONS[option];
  const source = code(baseUrl, feedId);
  return (
    <Stack gap="md">
      <SegmentedControl
        value={option}
        onChange={(value) => setOption(value as Option)}
        data={Object.entries(OPTIONS).map(([value, o]) => ({ value, label: o.label }))}
        style={{ alignSelf: "flex-start" }}
      />
      <Text size="sm" c="dimmed">
        {note}
      </Text>
      <Box pos="relative">
        <CopyButton value={source}>
          {({ copied, copy }) => (
            <Button
              size="compact-xs"
              variant="default"
              onClick={copy}
              pos="absolute"
              top={8}
              right={8}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          )}
        </CopyButton>
        {/* Focusable, so a keyboard can scroll it. */}
        <Code block mah={560} style={{ overflow: "auto" }} tabIndex={0}>
          {source}
        </Code>
      </Box>
      <Text size="sm" c="dimmed">
        Install with <Code>npm install @fairmint/cadf</Code> (restricted for now; access on
        request). The <Anchor href={CONSUMING}>consuming guide</Anchor> lists what every consumer
        must do.
      </Text>
    </Stack>
  );
}
