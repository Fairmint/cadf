import {
  Alert,
  Anchor,
  Box,
  Button,
  Container,
  Group,
  Loader,
  SegmentedControl,
  Select,
  SimpleGrid,
  Skeleton,
  Spoiler,
  Stack,
  Tabs,
  Text,
  TextInput,
  Title,
  VisuallyHidden,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { type FormEvent, useEffect, useState } from "react";
import { type CodeOption, CodePanel } from "./components/CodePanel";
import { InfoTip } from "./components/InfoTip";
import { MetricCard } from "./components/MetricCard";
import { MetricDetail } from "./components/MetricDetail";
import { SamplePanel } from "./components/SamplePanel";
import { VerifyDrawer } from "./components/VerifyDrawer";
import { declarationsOf, runFinishedLine } from "./lib/canton";
import { formatDate, plural } from "./lib/format";
import { SAMPLE_METRIC } from "./lib/sample";
import { buildSeries, heldNow } from "./lib/series";
import { EXAMPLE_BASE_URL } from "./lib/snippets";
import {
  baseUrlProblem,
  EXAMPLE_SOURCE,
  normalizeBaseUrl,
  SAMPLE_SOURCE,
  type Source,
  type SourceKind,
  searchFor,
  sourceFromParam,
} from "./lib/source";
import { failureAdvice, type StoreStatus, storeStatus, syncNotice } from "./lib/status";
import { type TabId, tabFromHash } from "./lib/tabs";
import { useConsumer } from "./lib/useConsumer";
import { PROBLEM_COLOR } from "./theme";

const REPO = "https://github.com/Fairmint/cadf";

const SAMPLE_LABEL = "Sample feed (synthetic)";

/** What the reader is looking at, for the two sources the page names itself. */
const SOURCE_NOTE: Partial<Record<SourceKind, string>> = {
  sample:
    "Made-up numbers and dates about company shares, signed inside your browser. A real feed can carry numbers about any asset.",
  example: "Read live from Fairmint, a publisher on Canton DevNet, which is a test network.",
};

interface Selection {
  readonly source: Source;
  /** What the reader typed for a custom URL, kept in `?feed=` even while it is invalid. */
  readonly draft: string;
  readonly feedId: string | null;
}

function initialSelection(): Selection {
  const params = new URLSearchParams(window.location.search);
  const feedId = params.get("feed_id");
  const { draft, ...source } = sourceFromParam(params.get("feed"), feedId);
  return { source, draft, feedId };
}

export function App() {
  const [selection, setSelection] = useState(initialSelection);
  const { source, feedId } = selection;
  const [draft, setDraft] = useState(selection.draft);
  const [tab, setTab] = useState<TabId>(() => tabFromHash(window.location.hash) ?? "metrics");
  const [drawerOpened, drawer] = useDisclosure(false);
  const [openSeries, setOpenSeries] = useState<string | null>(null);
  const [codeOption, setCodeOption] = useState<CodeOption>("quickstart");
  const { session, steps, busy, outcome, run, restart, tamper, correct } = useConsumer(
    source,
    feedId,
  );

  // Keep the publisher and feed in the URL, so a link opens the same view.
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    const next = searchFor(search, selection.source, selection.draft, selection.feedId);
    window.history.replaceState(null, "", `${pathname}${next}${hash}`);
  }, [selection]);

  // Follow a link or Back/Forward that changes only the #tab.
  useEffect(() => {
    // No hash is the first tab; a hash that names no tab leaves the tab open.
    const follow = () => {
      const { hash } = window.location;
      const named = hash === "" || hash === "#" ? "metrics" : tabFromHash(hash);
      if (named) setTab(named);
    };
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);

  const selectTab = (value: string | null) => {
    if (value !== "metrics" && value !== "code") return;
    setTab(value);
    window.history.replaceState(null, "", `#${value}`);
  };

  const showLedgerCode = () => {
    setCodeOption("ledger");
    selectTab("code");
    drawer.close();
    setOpenSeries(null);
  };

  const pick = (kind: SourceKind) => {
    const url = normalizeBaseUrl(draft);
    const custom: Source = { kind: "custom", baseUrl: baseUrlProblem(url) === null ? url : "" };
    const next = { sample: SAMPLE_SOURCE, example: EXAMPLE_SOURCE, custom }[kind];
    setSelection({ source: next, draft, feedId: null });
    setOpenSeries(null);
  };

  const load = (event: FormEvent) => {
    event.preventDefault();
    const url = normalizeBaseUrl(draft);
    if (baseUrlProblem(url) !== null) return;
    if (url === source.baseUrl) restart();
    else setSelection({ source: { kind: "custom", baseUrl: url }, draft, feedId: null });
  };

  const discovery = session?.discovery?.document ?? null;
  const lastRun = session?.runs.at(-1);
  // Kept while a retry runs, so "Try again" keeps keyboard focus.
  const failedStep =
    lastRun?.outcome === "fail" ? lastRun.steps.find((s) => s.status === "fail") : undefined;
  // An unknown ?feed_id= is a choice to make again, not an outage. A feed that
  // is no longer listed counts as unknown too, so the picker comes back.
  const unknownFeed = failedStep?.id === "keys" && feedId !== null;
  const feed = unknownFeed ? null : (session?.feed ?? null);
  const series = session
    ? buildSeries(session.records, session.effectiveCopies(), session.methodologyDocs)
    : [];
  const latest = series
    .flatMap((s) => s.points.filter((p) => p.effective).map((p) => p.item.as_of))
    .sort()
    .at(-1);
  const unreadable = [
    ...(session?.records ?? [])
      .filter((r) => r.verification.item === null)
      .map((r) => ({ key: r.key, name: r.key, verification: r.verification })),
    ...[...(session?.rejected ?? [])].map(([json, verification]) => ({
      key: json,
      name: "an item without a usable item_id",
      verification,
    })),
  ];
  const publisher = discovery?.publisher.display_name ?? "";
  const byline = [
    feed?.title.startsWith(publisher) ? null : publisher,
    latest ? `Updated ${formatDate(latest)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const draftProblem = draft.trim() === "" ? null : baseUrlProblem(draft);
  // Once a poll has succeeded, its steps stay one click away, even for an empty feed.
  const showStatus = busy || Boolean(session?.state);
  const status = session && !busy ? storeStatus(session) : null;
  const notice = session && !busy && !outcome ? syncNotice(session) : null;
  const sampleSeries =
    source.kind === "sample"
      ? series.find((s) => s.points.some((p) => p.item.metric === SAMPLE_METRIC))
      : undefined;
  const empty = unknownFeed
    ? `No feed named "${feedId}". Pick one above.`
    : lastRun?.outcome === "pick-feed"
      ? "Pick a feed above."
      : lastRun && lastRun.outcome !== "fail"
        ? "This feed has not published any items yet."
        : null;

  return (
    <Container size="lg" py="xl">
      <Group component="header" justify="space-between" mb="xl">
        <Text fw={600}>
          CADF{" "}
          <Text span c="dimmed" fw={400}>
            Canton Asset Data Feed
          </Text>
        </Text>
        <SegmentedControl
          size="xs"
          aria-label="Feed to read"
          value={source.kind}
          onChange={(value) => pick(value as SourceKind)}
          data={[
            { value: "sample", label: SAMPLE_LABEL },
            { value: "example", label: "Live example" },
            { value: "custom", label: "Any URL" },
          ]}
        />
      </Group>

      <Box component="main">
        <Title order={1} fz={{ base: "h2", sm: "h1" }}>
          Numbers you can check yourself
        </Title>
        <Text mt="xs" mb={40} maw={680}>
          A publisher signs numbers about its assets every day and records a fingerprint of them on
          the Canton ledger. This page downloads such a feed, checks every number in your browser
          and shows only those that pass.{" "}
          <Anchor href={`${REPO}/blob/main/docs/concepts.md`}>How it works</Anchor>
        </Text>

        {source.kind === "custom" ? (
          <form onSubmit={load} noValidate>
            <Group align="flex-start" mb="xl">
              <TextInput
                aria-label="Publisher base URL"
                placeholder="https://feed.example.com/cadf"
                value={draft}
                onChange={(e) => setDraft(e.currentTarget.value)}
                error={draftProblem}
                style={{ flex: 1 }}
              />
              <Button type="submit" disabled={busy || draft.trim() === "" || draftProblem !== null}>
                Load
              </Button>
            </Group>
          </form>
        ) : null}

        {discovery || showStatus ? (
          <Group justify="space-between" align="flex-end" mb="lg">
            <div>
              {feed ? (
                <Group gap={4} wrap="nowrap">
                  <Title order={2} fz={{ base: "h3", sm: "h2" }}>
                    {source.kind === "sample" ? SAMPLE_LABEL : feed.title}
                  </Title>
                  <InfoTip label="What is checked">
                    Your browser checks each number's signature, its place in the day's published
                    set and the feed's history before showing it. It does not read the Canton
                    ledger.
                  </InfoTip>
                </Group>
              ) : null}
              {byline ? (
                <Text c="dimmed" size="sm" mt={4}>
                  {byline}
                </Text>
              ) : null}
              {SOURCE_NOTE[source.kind] ? (
                <Text c="dimmed" size="sm" maw={560}>
                  {SOURCE_NOTE[source.kind]}
                </Text>
              ) : null}
            </div>
            {showStatus ? <StatusButton status={status} onClick={drawer.open} /> : null}
          </Group>
        ) : null}

        {discovery && (discovery.feeds.length > 1 || (feedId !== null && feed === null)) ? (
          <Select
            label="Feed"
            placeholder="Pick a feed"
            data={discovery.feeds.map((f) => ({ value: f.feed_id, label: f.title }))}
            value={feed?.feed_id ?? null}
            onChange={(id) => setSelection({ ...selection, feedId: id })}
            allowDeselect={false}
            maw={360}
            mb="lg"
          />
        ) : null}

        {failedStep && !unknownFeed ? (
          <Alert color="red" title="Could not read this feed" mb="lg">
            {failureAdvice(failedStep, source.kind)}
            <Group gap="xs" mt="sm">
              <Button
                size="xs"
                variant="default"
                aria-disabled={busy}
                onClick={() => {
                  if (busy) return;
                  // A sample feed that could not run is started anew.
                  if (source.kind === "sample") restart();
                  else run("again");
                }}
              >
                {busy ? "Trying…" : "Try again"}
              </Button>
              <Button size="xs" variant="subtle" color="gray" onClick={drawer.open}>
                See the steps
              </Button>
            </Group>
          </Alert>
        ) : null}

        {notice ? (
          <Alert
            color="yellow"
            title={notice.title}
            // Yellow text on light yellow is too faint to read.
            styles={{ title: { color: "var(--mantine-color-text)" } }}
            mb="lg"
          >
            {notice.text}
            <Spoiler
              maxHeight={34}
              showLabel="Show all reasons"
              hideLabel="Hide"
              mt="xs"
              styles={{
                control: {
                  color: "inherit",
                  fontSize: "var(--mantine-font-size-xs)",
                  textDecoration: "underline",
                },
              }}
            >
              {notice.reasons.map((reason) => (
                <Text key={reason} size="xs" style={{ overflowWrap: "anywhere" }}>
                  {reason}
                </Text>
              ))}
            </Spoiler>
          </Alert>
        ) : null}

        <Tabs value={tab} onChange={selectTab}>
          <Tabs.List>
            <Tabs.Tab value="metrics">Metrics</Tabs.Tab>
            <Tabs.Tab value="code">Code</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="metrics" pt="lg">
            {sampleSeries ? (
              <SamplePanel
                busy={busy}
                outcome={outcome}
                name={sampleSeries.name}
                onTamper={tamper}
                onCorrect={correct}
                onReset={restart}
                onShowSteps={drawer.open}
                onShowItem={() => setOpenSeries(sampleSeries.key)}
              />
            ) : null}
            {series.length > 0 ? (
              <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }}>
                {series.map((s) => (
                  <MetricCard
                    key={s.key}
                    series={s}
                    latest={latest}
                    onOpen={() => setOpenSeries(s.key)}
                  />
                ))}
              </SimpleGrid>
            ) : busy ? (
              <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }}>
                {[1, 2, 3].map((n) => (
                  <Skeleton key={n} h={150} radius="md" />
                ))}
              </SimpleGrid>
            ) : empty ? (
              <Stack align="center" gap="sm" py="xl">
                <Text c="dimmed" ta="center">
                  {empty}
                </Text>
                {status?.tone === "empty" && lastRun?.outcome !== "pick-feed" && !unknownFeed ? (
                  <Button size="xs" variant="default" onClick={() => pick("sample")}>
                    Open the sample feed
                  </Button>
                ) : null}
              </Stack>
            ) : null}
            {series.some((s) => heldNow(s)) ? (
              <Text size="sm" c="dimmed" mt="md">
                Held: the publisher repeats the last released value until it releases a new one.
              </Text>
            ) : null}
            {unreadable.length > 0 ? (
              <Stack gap={4} mt="md">
                {unreadable.map((r) => (
                  <Text
                    key={r.key}
                    size="sm"
                    c={PROBLEM_COLOR}
                    style={{ overflowWrap: "anywhere" }}
                  >
                    Could not read {r.name}: {r.verification.checks.schema.problems[0] ?? "invalid"}
                  </Text>
                ))}
              </Stack>
            ) : null}
          </Tabs.Panel>

          <Tabs.Panel value="code" pt="lg">
            <CodePanel
              sample={source.kind === "sample"}
              baseUrl={(source.kind !== "sample" && source.baseUrl) || EXAMPLE_BASE_URL}
              feedId={feed?.feed_id ?? feedId}
              option={codeOption}
              onOptionChange={setCodeOption}
            />
          </Tabs.Panel>
        </Tabs>
      </Box>

      <Stack component="footer" gap={4} mt={64}>
        <Text size="xs" c="dimmed" ta="center">
          This page checks what the publisher serves and does not ask a Canton node. The Code tab
          shows how to check a feed on the ledger too.
        </Text>
        <Group gap="md" justify="center">
          <Anchor size="xs" href={`${REPO}/blob/main/docs/concepts.md`}>
            Concepts
          </Anchor>
          <Anchor size="xs" href={`${REPO}/blob/main/spec/SPEC.md`}>
            Specification
          </Anchor>
          <Anchor size="xs" href={`${REPO}/blob/main/docs/consuming.md`}>
            Consuming guide
          </Anchor>
          <Anchor size="xs" href={`${REPO}/tree/main/demo`}>
            Source
          </Anchor>
        </Group>
      </Stack>

      {/* Announces each step as it runs, then how the run ended. */}
      <VisuallyHidden role="status" aria-live="polite">
        {busy
          ? (steps.find((s) => s.status === "running")?.title ?? "Verifying")
          : lastRun
            ? runFinishedLine(lastRun.run, lastRun.outcome, status?.tone === "empty")
            : ""}
      </VisuallyHidden>
      <MetricDetail
        series={series.find((s) => s.key === openSeries) ?? null}
        declarations={declarationsOf(session?.archives.values() ?? [])}
        onClose={() => setOpenSeries(null)}
        onShowLedgerCode={showLedgerCode}
      />
      <VerifyDrawer
        opened={drawerOpened}
        onClose={drawer.close}
        steps={steps}
        busy={busy}
        canPollAgain={Boolean(session?.state)}
        onPollAgain={() => run("again")}
        onRestart={restart}
        onShowLedgerCode={showLedgerCode}
      />
    </Container>
  );
}

const STATUS_COLOR = { ok: "teal", warn: "yellow", fail: "red", empty: "gray" } as const;

/** The one status on the page: what the store holds, coloured by state. Opens the steps. */
function StatusButton({ status, onClick }: { status: StoreStatus | null; onClick: () => void }) {
  const label =
    status === null
      ? "Verifying…"
      : status.tone === "fail"
        ? `${plural(status.count, "item")} not verified`
        : status.tone === "warn"
          ? "Verified with warnings"
          : status.tone === "empty"
            ? "No items yet"
            : `${plural(status.count, "item")} verified`;
  return (
    <Button
      variant="light"
      color={status ? STATUS_COLOR[status.tone] : "gray"}
      {...(status?.tone === "warn" ? { c: "var(--mantine-color-text)" } : {})}
      onClick={onClick}
      leftSection={status ? null : <Loader size={14} color="gray" />}
    >
      {label}
    </Button>
  );
}
