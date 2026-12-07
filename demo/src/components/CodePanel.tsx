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
import { type ReactNode, useState } from "react";
import { browserSnippet, cliCommands, dailyJob, httpRecipe, quickstart } from "../lib/snippets";

const REPO = "https://github.com/Fairmint/cadf/blob/main";

interface Option {
  readonly label: string;
  readonly note: ReactNode;
  readonly code: (baseUrl: string, feedId: string | null) => string;
}

const OPTIONS = {
  quickstart: {
    label: "Quickstart",
    note: "Paste into quickstart.mjs and run it with Node.js 22 or later: it prints the newest verified value of each metric.",
    code: quickstart,
  },
  daily: {
    label: "Node.js daily job",
    note: "Run once a day from cron. It saves its state to a file, appends each newly verified item to a JSONL file, and exits 1 when an item fails a check, 2 when the feed cannot be read.",
    code: dailyJob,
  },
  browser: {
    label: "Browser",
    note: "The same in a web page, with its state in localStorage.",
    code: browserSnippet,
  },
  http: {
    label: "Plain HTTP",
    note: (
      <>
        For any language: discovery, then the feed from a cursor. Verify every item before you use
        it, as <Anchor href={`${REPO}/spec/VERIFY.md`}>spec/VERIFY.md</Anchor> describes.
      </>
    ),
    code: httpRecipe,
  },
  cli: {
    label: "Command line",
    note: "Check a whole feed; exits 0 when every item passes. --ledger also checks each declaration on Canton, which this page does not do.",
    code: cliCommands,
  },
} satisfies Record<string, Option>;
type OptionKey = keyof typeof OPTIONS;

const isOptionKey = (value: string): value is OptionKey => Object.hasOwn(OPTIONS, value);

export function CodePanel({ baseUrl, feedId }: { baseUrl: string; feedId: string | null }) {
  const [option, setOption] = useState<OptionKey>("quickstart");
  const { note, code }: Option = OPTIONS[option];
  const source = code(baseUrl, feedId);
  return (
    <Stack gap="md">
      <SegmentedControl
        value={option}
        onChange={(value) => {
          if (isOptionKey(value)) setOption(value);
        }}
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
        Install with <Code>npm install @fairmint/cadf</Code>. The{" "}
        <Anchor href={`${REPO}/docs/consuming.md`}>consuming guide</Anchor> explains each step.
      </Text>
    </Stack>
  );
}
