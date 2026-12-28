import { Sparkline } from "@mantine/charts";
import { Box, Card, Text } from "@mantine/core";
import { formatValue, plural, valueDate } from "../lib/format";
import { heldLine, type Series, sparklineValues } from "../lib/series";
import { PROBLEM_COLOR } from "../theme";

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
  const latest = series.points.filter((p) => p.effective && !p.item.withdrawn).at(-1)?.item;
  const failed = series.points.filter((p) => !p.effective);
  const dateLine = heldLine(series, feedLatest);
  const notVerified =
    failed.length === 1
      ? `${valueDate(failed[0].item)} not verified`
      : failed.length > 1
        ? `${failed.length} ${series.kind === "flow" ? "periods" : "dates"} not verified`
        : null;
  // A usable value with another copy beside it: that copy failed, and is not used.
  const altered = series.points.filter((p) => p.effective && p.copies.length > 1).length;
  const problem =
    [
      notVerified,
      altered > 0 ? `${plural(altered, "altered copy", "altered copies")} rejected` : null,
    ]
      .filter(Boolean)
      .join(" · ") || null;
  const line = [dateLine, problem].filter(Boolean);
  const spark = sparklineValues(series);
  return (
    <Card
      withBorder
      padding="lg"
      component="button"
      className="mantine-focus-auto"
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
        <Text size="xs" c={problem ? PROBLEM_COLOR : "dimmed"}>
          {line.join(" · ")}
        </Text>
      ) : null}
      {/* Inert: the chart is a picture of the card, not a second thing to tab to. */}
      <Box mt="auto" pt="md" inert>
        {spark.length > 1 ? (
          <Sparkline h={48} color="indigo.5" connectNulls={false} data={spark} />
        ) : (
          <Box h={48} />
        )}
      </Box>
    </Card>
  );
}
