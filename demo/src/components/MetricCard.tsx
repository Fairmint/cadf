import { Sparkline } from "@mantine/charts";
import { Box, Card, Text } from "@mantine/core";
import { dateOf, formatDate, formatValue, heldState } from "../lib/format";
import type { Series } from "../lib/series";

/**
 * One metric at a glance: its latest usable value and its history. Click for the details.
 * `latest` is the feed's newest snapshot (`as_of`).
 */
export function MetricCard({
  series,
  latest: feedLatest,
  onOpen,
}: {
  series: Series;
  latest: string | undefined;
  onOpen: () => void;
}) {
  const latest = series.points.filter((p) => p.effective).at(-1)?.item;
  const failed = series.points.filter((p) => !p.effective);
  // A date line only when it says something: the value is held (or may be), it is
  // older than the feed's newest snapshot (no longer served, or another unit), or a value failed.
  const held = latest ? heldState(latest).held : false;
  const heldLine =
    held === null
      ? "Held state unknown"
      : held && latest
        ? `Held since ${formatDate(latest.release.value_as_of)}`
        : latest && feedLatest && dateOf(latest.as_of) < dateOf(feedLatest)
          ? `As of ${formatDate(latest.release.value_as_of)}`
          : null;
  const notVerified =
    failed.length === 1
      ? `${formatDate(failed[0].item.release.value_as_of)} not verified`
      : failed.length > 1
        ? `${failed.length} dates not verified`
        : null;
  const line = [heldLine, notVerified].filter(Boolean);
  return (
    <Card
      withBorder
      padding="lg"
      component="button"
      onClick={onOpen}
      style={{ textAlign: "left", cursor: "pointer" }}
    >
      <Text size="sm" c="dimmed" lineClamp={1}>
        {series.name}
      </Text>
      <Text fz={28} fw={600} mt={4}>
        {latest ? formatValue(latest.value, latest.unit) : "–"}
      </Text>
      {line.length > 0 ? (
        <Text size="xs" c={notVerified ? "red" : "dimmed"}>
          {line.join(" · ")}
        </Text>
      ) : null}
      <Box mt="auto" pt="md">
        {series.points.length > 1 ? (
          <Sparkline
            h={48}
            connectNulls={false}
            data={series.points.map((p) => (p.effective ? Number(p.item.value) : null))}
          />
        ) : (
          <Box h={48} />
        )}
      </Box>
    </Card>
  );
}
