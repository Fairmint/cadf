import { Sparkline } from "@mantine/charts";
import { Box, Card, Text } from "@mantine/core";
import { formatDate, formatValue, heldState } from "../lib/format";
import type { Series } from "../lib/series";

/** One metric at a glance: its latest usable value and its history. Click for the details. */
export function MetricCard({ series, onOpen }: { series: Series; onOpen: () => void }) {
  const latest = series.points.filter((p) => p.effective).at(-1)?.item;
  const newest = series.points.at(-1);
  // A date line only when it says something: the value is held, or the newest value failed.
  const stale = newest && !newest.effective ? newest.item.release.value_as_of : null;
  const held = latest && heldState(latest).held === true ? latest.release.value_as_of : null;
  const line = [
    held && `Held since ${formatDate(held)}`,
    stale && `${formatDate(stale)} not verified`,
  ].filter(Boolean);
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
        <Text size="xs" c={stale ? "red" : "dimmed"}>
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
