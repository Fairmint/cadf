import {
  Anchor,
  Button,
  Code,
  CopyButton,
  Group,
  SegmentedControl,
  Stack,
  Text,
} from "@mantine/core";
import type { ReactNode } from "react";
import {
  browserSnippet,
  cantonLedger,
  cliCommands,
  dailyJob,
  flows,
  httpRecipe,
  quickstart,
} from "../lib/snippets";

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
  flows: {
    label: "Flows",
    note: "Paste into flows.mjs and run it: for each flow it prints every distinct period's amount once and sums them. A held period repeats under new item ids, so a flow is read by period, never added up by as_of.",
    code: flows,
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
  ledger: {
    label: "Canton ledger",
    note: "The check this page cannot run: it has no Canton participant to ask. Run it where you have a Ledger JSON API and a party that can read the declarations, after replacing the placeholders. In a feed with a history log it confirms the feed's head is on the ledger, active, and holds the log the feed serves, which commits to every snapshot; in a feed that keeps every declaration active, it confirms each snapshot's declaration. The Command line option runs the same check with --ledger.",
    code: cantonLedger,
  },
  cli: {
    label: "Command line",
    note: "Check a whole feed; exits 0 when every item passes. --ledger also checks the feed on Canton (its head, or each declaration of a feed without a log), which this page does not do.",
    code: cliCommands,
  },
} satisfies Record<string, Option>;
export type CodeOption = keyof typeof OPTIONS;

const isOptionKey = (value: string): value is CodeOption => Object.hasOwn(OPTIONS, value);

/** The code to consume this feed yourself, one snippet at a time. */
export function CodePanel({
  baseUrl,
  feedId,
  option,
  onOptionChange,
}: {
  baseUrl: string;
  feedId: string | null;
  option: CodeOption;
  onOptionChange: (option: CodeOption) => void;
}) {
  const { label, note, code }: Option = OPTIONS[option];
  const source = code(baseUrl, feedId);
  return (
    <Stack gap="md">
      <Group justify="space-between">
        <SegmentedControl
          value={option}
          onChange={(value) => {
            if (isOptionKey(value)) onOptionChange(value);
          }}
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
      <Text size="sm" c="dimmed">
        {note}
      </Text>
      {/* Focusable, so a keyboard can scroll it; a region, so its label is read. */}
      <Code block mah={560} tabIndex={0} role="region" aria-label={`${label} code`}>
        {source}
      </Code>
      <Text size="sm" c="dimmed">
        Install with <Code>npm install @fairmint/cadf</Code> (restricted to the @fairmint npm
        organization for now). The{" "}
        <Anchor href={`${REPO}/docs/consuming.md`}>consuming guide</Anchor> explains each step.
      </Text>
    </Stack>
  );
}
