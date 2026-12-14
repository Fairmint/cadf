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
import { VerifyDrawer } from "./components/VerifyDrawer";
import { declarationsOf, runFinishedLine } from "./lib/canton";
import { formatDate, plural } from "./lib/format";
import { buildSeries } from "./lib/series";
import { EXAMPLE_BASE_URL } from "./lib/snippets";
import {
  baseUrlProblem,
  EXAMPLE_FEED,
  normalizeBaseUrl,
  type Source,
  type SourceKind,
  searchFor,
  sourceFromParam,
} from "./lib/source";
import { failureAdvice, type StoreStatus, storeStatus } from "./lib/status";
import { type TabId, tabFromHash } from "./lib/tabs";
import { useConsumer } from "./lib/useConsumer";

const REPO = "https://github.com/Fairmint/cadf";

interface Selection {
  readonly source: Source;
  /** What the reader typed for a custom URL, kept in `?feed=` even while it is invalid. */
  readonly draft: string;
  readonly feedId: string | null;
}

function initialSelection(): Selection {
  const params = new URLSearchParams(window.location.search);
  const { draft, ...source } = sourceFromParam(params.get("feed"));
  return { source, draft, feedId: params.get("feed_id") };
}

export function App() {
  const [selection, setSelection] = useState(initialSelection);
  const { source, feedId } = selection;
  const [draft, setDraft] = useState(selection.draft);
  const [tab, setTab] = useState<TabId>(() => tabFromHash(window.location.hash) ?? "metrics");
  const [drawerOpened, drawer] = useDisclosure(false);
  const [openSeries, setOpenSeries] = useState<string | null>(null);
  const [codeOption, setCodeOption] = useState<CodeOption>("quickstart");
  const { session, steps, busy, run, restart } = useConsumer(source.baseUrl, feedId);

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
    const baseUrl =
      kind === "example" ? EXAMPLE_FEED.baseUrl : baseUrlProblem(url) === null ? url : "";
    setSelection({ source: { kind, baseUrl }, draft, feedId: null });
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
  const empty = unknownFeed
    ? `No feed named "${feedId}". Pick one above.`
    : lastRun?.outcome === "pick-feed"
      ? "Pick a feed above."
      : lastRun && lastRun.outcome !== "fail"
        ? "No values yet."
        : null;

  return (
    <Container size="lg" py="xl">
      <Group component="header" justify="space-between" mb={40}>
        <Text fw={600}>
          CADF{" "}
          <Text span c="dimmed" fw={400}>
            Canton Asset Data Feed
          </Text>
        </Text>
        <SegmentedControl
          size="xs"
          value={source.kind}
          onChange={(value) => pick(value as SourceKind)}
          data={[
            { value: "example", label: EXAMPLE_FEED.label },
            { value: "custom", label: "Custom URL" },
          ]}
        />
      </Group>

      <Box component="main">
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
                    {feed.title}
                  </Title>
                  <InfoTip>
                    Signed daily metrics, anchored on Canton. Your browser checks every value
                    against what the publisher serves before showing it. It does not read the
                    ledger.
                  </InfoTip>
                </Group>
              ) : null}
              {byline ? (
                <Text c="dimmed" size="sm" mt={4}>
                  {byline}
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
          <Alert color="error" title="Could not read this feed" mb="lg">
            {failureAdvice(failedStep, source.kind === "custom")}
            <Group gap="xs" mt="sm">
              <Button
                size="xs"
                variant="default"
                aria-disabled={busy}
                onClick={() => {
                  if (!busy) run("again");
                }}
              >
                {busy ? "Trying…" : "Try again"}
              </Button>
              <Button size="xs" variant="subtle" color="error" onClick={drawer.open}>
                See the steps
              </Button>
            </Group>
          </Alert>
        ) : null}

        <Tabs value={tab} onChange={selectTab}>
          <Tabs.List>
            <Tabs.Tab value="metrics">Metrics</Tabs.Tab>
            <Tabs.Tab value="code">Code</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="metrics" pt="lg">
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
              <Text c="dimmed" ta="center" py="xl">
                {empty}
              </Text>
            ) : null}
            {unreadable.length > 0 ? (
              <Stack gap={4} mt="md">
                {unreadable.map((r) => (
                  <Text key={r.key} size="sm" c="error" style={{ overflowWrap: "anywhere" }}>
                    Could not read {r.name}: {r.verification.checks.schema.problems[0] ?? "invalid"}
                  </Text>
                ))}
              </Stack>
            ) : null}
          </Tabs.Panel>

          <Tabs.Panel value="code" pt="lg">
            <CodePanel
              baseUrl={source.baseUrl || EXAMPLE_BASE_URL}
              feedId={feed?.feed_id ?? feedId}
              option={codeOption}
              onOptionChange={setCodeOption}
            />
          </Tabs.Panel>
        </Tabs>
      </Box>

      <Stack component="footer" gap={4} mt={64}>
        <Text size="xs" c="dimmed" ta="center">
          Runs a CADF consumer in your browser. It checks what the publisher serves and does not
          query a Canton node; the Code tab's Canton ledger option shows the on-ledger check.
        </Text>
        <Group gap="md" justify="center">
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
            ? runFinishedLine(lastRun.run, lastRun.outcome)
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

const STATUS_COLOR = { ok: "success", warn: "warning", fail: "error" } as const;

/** The one status on the page: what the store holds, coloured by state. Opens the steps. */
function StatusButton({ status, onClick }: { status: StoreStatus | null; onClick: () => void }) {
  const label =
    status === null
      ? "Verifying…"
      : status.tone === "fail"
        ? `${plural(status.count, "item")} not verified`
        : status.tone === "warn"
          ? "Verified with warnings"
          : `${plural(status.count, "item")} verified`;
  return (
    <Button
      variant="light"
      color={status ? STATUS_COLOR[status.tone] : "gray"}
      onClick={onClick}
      leftSection={status ? null : <Loader size={14} color="gray" />}
    >
      {label}
    </Button>
  );
}
