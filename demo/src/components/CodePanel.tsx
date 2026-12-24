import {
  Anchor,
  Button,
  Code,
  CopyButton,
  Group,
  NativeSelect,
  SegmentedControl,
  Stack,
  Text,
} from "@mantine/core";
import type { ReactNode } from "react";
import {
  browserSnippet,
  cantonLedger,
  cliCommands,
  flows,
  httpRecipe,
  quickstart,
  scheduledJob,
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
    note: "Paste into flows.mjs and run it. A flow is an amount over a period, such as shares issued: this prints every period's amount once and sums them. A held period repeats under new item ids, so a flow is read by period, never added up by as_of.",
    code: flows,
  },
  daily: {
    label: "Node.js scheduled job",
    note: "Run from cron, as often as you need new values. It saves its state to a file, appends each newly verified item to a JSONL file, and exits 1 when an item fails a check, 2 when the feed cannot be read.",
    code: scheduledJob,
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
        For any language: the publisher's discovery document, then the feed from a cursor, the
        bookmark of the last item you read. Verify every item before you use it, as{" "}
        <Anchor href={`${REPO}/spec/VERIFY.md`}>spec/VERIFY.md</Anchor> describes.
      </>
    ),
    code: httpRecipe,
  },
  ledger: {
    label: "Canton ledger",
    note: "The check this page cannot run: it has no Canton participant to ask. Run it where you have a Ledger JSON API and a party that can read the declarations, after replacing the placeholders. It confirms the feed's head is on the ledger, active, and holds the history log the feed serves, which commits to every snapshot. The Command line option runs the same check with --ledger.",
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
  sample,
  baseUrl,
  feedId,
  option,
  onOptionChange,
}: {
  /** The page reads its own sample feed, which no program outside it can reach. */
  sample: boolean;
  baseUrl: string;
  feedId: string | null;
  option: CodeOption;
  onOptionChange: (option: CodeOption) => void;
}) {
  const { label, note, code }: Option = OPTIONS[option];
  const source = code(baseUrl, feedId);
  const choices = Object.entries(OPTIONS).map(([value, o]) => ({ value, label: o.label }));
  const pick = (value: string) => {
    if (isOptionKey(value)) onOptionChange(value);
  };
  return (
    <Stack gap="md">
      <Group justify="space-between">
        <SegmentedControl
          visibleFrom="md"
          aria-label="Example"
          value={option}
          onChange={pick}
          data={choices}
        />
        {/* The options do not fit side by side on a small screen. */}
        <NativeSelect
          hiddenFrom="md"
          aria-label="Example"
          value={option}
          onChange={(event) => pick(event.currentTarget.value)}
          data={choices}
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
      {sample ? (
        <Text size="sm">
          The sample feed exists only in this page. Replace the address below with a publisher's, or
          pick a feed above to fill it in. To try the code offline, see{" "}
          <Anchor href={`${REPO}/docs/consuming.md#testing-your-integration`}>
            testing your integration
          </Anchor>
          .
        </Text>
      ) : null}
      {/* Focusable, so a keyboard can scroll it; a region, so its label is read. */}
      <Code block mah={560} tabIndex={0} role="region" aria-label={`${label} code`}>
        {source}
      </Code>
      <Text size="sm" c="dimmed">
        Install with <Code>npm install @fairmint/cadf</Code>. The{" "}
        <Anchor href={`${REPO}/docs/consuming.md`}>consuming guide</Anchor> explains each step.
      </Text>
    </Stack>
  );
}
