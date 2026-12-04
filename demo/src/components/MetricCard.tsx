import { Sparkline } from "@mantine/charts";
import { Card, Text } from "@mantine/core";
import { formatDate, formatValue, heldState } from "../lib/format";
import type { Series } from "../lib/series";

/** One metric at a glance: its latest value and its history. Click for the details. */
export function MetricCard({ series, onOpen }: { series: Series; onOpen: () => void }) {
  const latest = series.points.at(-1)?.item;
  if (!latest) return null;
  const held = heldState(latest).held === true;
  return (
    <Card withBorder padding="lg" component="button" onClick={onOpen} style={{ textAlign: "left" }}>
      <Text size="sm" c="dimmed" lineClamp={1}>
        {series.name}
      </Text>
      <Text fz={28} fw={600} mt={4}>
        {formatValue(latest.value, latest.unit)}
      </Text>
      <Text size="xs" c="dimmed">
        {held
          ? `Held since ${formatDate(latest.release.value_as_of)}`
          : formatDate(latest.release.value_as_of)}
      </Text>
      <Sparkline
        mt="md"
        h={48}
        data={series.points.map((p) => Number(p.item.value))}
        curveType="monotone"
        fillOpacity={0.2}
      />
    </Card>
  );
}
