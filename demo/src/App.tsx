import {
  Alert,
  Anchor,
  Box,
  Button,
  Card,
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
import { CodePanel } from "./components/CodePanel";
import { MetricCard } from "./components/MetricCard";
import { MetricDetail } from "./components/MetricDetail";
import { VerifyDrawer } from "./components/VerifyDrawer";
import { LEDGER_CHECK_URL, runFinishedLine } from "./lib/canton";
import { dateOf, formatDate } from "./lib/format";
import { buildSeries } from "./lib/series";
import {
  baseUrlProblem,
  DEVNET_BASE_URL,
  normalizeBaseUrl,
  type Source,
  type SourceKind,
  searchFor,
  sourceFromParam,
} from "./lib/source";
import { feedStatus } from "./lib/status";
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
  const { session, steps, busy, run, restart } = useConsumer(source.baseUrl, feedId);

  // Keep the publisher and feed in the URL, so a link opens the same view.
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    const next = searchFor(search, selection.source, selection.draft, selection.feedId);
    window.history.replaceState(null, "", `${pathname}${next}${hash}`);
  }, [selection]);

  // Follow the hash when it changes in place (a link, Back or Forward).
  useEffect(() => {
    const onHash = () => setTab(tabFromHash(window.location.hash) ?? "metrics");
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const selectTab = (value: string | null) => {
    const id = tabFromHash(value ?? "");
    if (!id) return;
    setTab(id);
    window.history.replaceState(null, "", `#${id}`);
  };

  const pick = (kind: SourceKind) => {
    const url = normalizeBaseUrl(draft);
    const baseUrl =
      kind === "devnet" ? DEVNET_BASE_URL : kind === "custom" && !baseUrlProblem(url) ? url : "";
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
  const feed = session?.feed ?? null;
  const lastRun = session?.runs.at(-1);
  const series = session ? buildSeries(session.effectiveRecords(), session.methodologyDocs) : [];
  const latest = series
    .flatMap((s) => s.points.map((p) => p.item.as_of))
    .sort()
    .at(-1);
  const failedStep = lastRun?.steps.find((s) => s.status === "fail");
  const draftProblem = draft.trim() === "" ? null : baseUrlProblem(draft);

  const status = feedStatus(session, busy);

  return (
    <Container size="lg" py="xl">
      <Group component="header" justify="space-between" mb={40}>
        <Text fw={700}>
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
            { value: "devnet", label: "DevNet" },
            { value: "mainnet", label: "MainNet" },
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

        {source.kind === "mainnet" ? (
          <Alert title="MainNet is not live yet" mb="xl">
            Pick DevNet to see a live feed, or enter any publisher's URL.
          </Alert>
        ) : null}

        {session ? (
          <Group justify="space-between" align="flex-end" mb="lg">
            {discovery ? (
              <div>
                <Title order={2}>{feed?.title ?? discovery.publisher.display_name}</Title>
                <Text c="dimmed" size="sm" mt={4}>
                  {discovery.publisher.display_name} · {discovery.network}
                  {latest ? ` · latest snapshot ${formatDate(latest)}` : ""}
                </Text>
              </div>
            ) : (
              <div />
            )}
            <Button
              variant="light"
              color={status.color}
              onClick={drawer.open}
              leftSection={busy ? <Loader size={14} color="gray" /> : null}
            >
              {status.label}
            </Button>
          </Group>
        ) : null}

        {/* Several feeds to choose from, or a ?feed_id= that discovery does not list. */}
        {discovery && (discovery.feeds.length > 1 || (feedId !== null && !feed && !busy)) ? (
          <Select
            label="Feed"
            placeholder="Pick a feed"
            data={discovery.feeds.map((f) => ({ value: f.feed_id, label: f.title }))}
            value={feed?.feed_id ?? feedId}
            onChange={(id) => setSelection({ ...selection, feedId: id })}
            allowDeselect={false}
            maw={360}
            mb="lg"
          />
        ) : null}

        {failedStep && !busy ? (
          <Alert
            color="red"
            title={lastRun?.outcome === "fail" ? "The consumer stopped" : "Some items failed"}
            mb="lg"
          >
            <Text size="sm">{failedStep.summary}</Text>
            <Anchor component="button" size="sm" mt={4} onClick={drawer.open}>
              See the steps
            </Anchor>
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
                    latestDate={latest && dateOf(latest)}
                    onOpen={() => setOpenSeries(s.key)}
                  />
                ))}
              </SimpleGrid>
            ) : busy ? (
              <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }}>
                {[1, 2, 3].map((n) => (
                  <Skeleton key={n} h={170} radius="md" />
                ))}
              </SimpleGrid>
            ) : source.kind === "mainnet" ? null : (
              <Card withBorder padding="xl">
                <Text c="dimmed" ta="center">
                  {!session
                    ? "Enter a publisher's base URL above."
                    : lastRun?.outcome === "pick-feed"
                      ? "This publisher lists several feeds. Pick one above."
                      : lastRun?.outcome === "fail"
                        ? "Nothing to show: the feed could not be read and verified."
                        : "No verified values yet."}
                </Text>
              </Card>
            )}
          </Tabs.Panel>

          <Tabs.Panel value="code" pt="lg">
            <CodePanel
              baseUrl={source.baseUrl || "https://feed.example.com"}
              feedId={feed?.feed_id ?? feedId}
            />
          </Tabs.Panel>
        </Tabs>
      </Box>

      <Stack component="footer" gap={4} mt={64}>
        <Text size="xs" c="dimmed" ta="center">
          Verified by your browser from what the publisher serves; not checked on Canton.
        </Text>
        <Group gap="md" justify="center">
          <Anchor size="xs" href={`${REPO}/blob/main/spec/SPEC.md`}>
            Specification
          </Anchor>
          <Anchor size="xs" href={`${REPO}/blob/main/docs/consuming.md`}>
            Consuming guide
          </Anchor>
          <Anchor size="xs" href={LEDGER_CHECK_URL}>
            Check on Canton
          </Anchor>
          <Anchor size="xs" href={`${REPO}/tree/main/demo`}>
            Source
          </Anchor>
        </Group>
      </Stack>

      {/* Announces each step as it runs and the result when the run ends. */}
      <VisuallyHidden role="status" aria-live="polite">
        {busy
          ? (steps.find((s) => s.status === "running")?.title ?? "Verifying")
          : lastRun
            ? runFinishedLine(lastRun.run, lastRun.outcome)
            : ""}
      </VisuallyHidden>

      <MetricDetail
        series={series.find((s) => s.key === openSeries) ?? null}
        onClose={() => setOpenSeries(null)}
      />
      <VerifyDrawer
        opened={drawerOpened}
        onClose={drawer.close}
        steps={steps}
        busy={busy}
        finished={lastRun && !busy ? runFinishedLine(lastRun.run, lastRun.outcome) : null}
        canPollAgain={(session?.state ?? null) !== null}
        onRun={run}
        onRestart={restart}
      />
    </Container>
  );
}
