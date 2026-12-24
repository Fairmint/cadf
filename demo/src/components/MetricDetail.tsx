import type { ArchiveDocument, CadfItem } from "@fairmint/cadf/consumer";
import { AreaChart, BarChart } from "@mantine/charts";
import {
  Accordion,
  Anchor,
  Code,
  Group,
  Modal,
  Paper,
  ScrollArea,
  Stack,
  Table,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { type ReactNode, useState } from "react";
import { type BarShapeProps, Rectangle } from "recharts";
import { ANCHOR_AS_SERVED, LEDGER_CHECK_URL, WHO_CAN_CHECK } from "../lib/canton";
import {
  compactValue,
  dimensionsLabel,
  formatPeriod,
  formatStartTick,
  formatTimestamp,
  formatValue,
  formatValueInstant,
  formatValueTick,
  heldState,
  shorten,
  valueDate,
} from "../lib/format";
import {
  type FlowBarRow,
  flowBars,
  type Point,
  pointProblems,
  type Series,
  zeroBasedDomain,
} from "../lib/series";
import { PROBLEM_COLOR } from "../theme";
import { Breakable } from "./Breakable";
import { InfoTip } from "./InfoTip";

type Declaration = ArchiveDocument["snapshots"][number]["declaration"];

/** Label and value rows; a row whose value is null is left out. */
function Facts({ rows }: { rows: readonly [string, ReactNode][] }) {
  return (
    <Table variant="vertical" layout="fixed" fz="sm">
      <Table.Tbody>
        {rows
          .filter(([, value]) => value !== null)
          .map(([label, value]) => (
            <Table.Tr key={label}>
              <Table.Th w={120}>{label}</Table.Th>
              <Table.Td style={{ overflowWrap: "anywhere", whiteSpace: "pre-line" }}>
                {value}
              </Table.Td>
            </Table.Tr>
          ))}
      </Table.Tbody>
    </Table>
  );
}

/** Everything about one value: its release and checks, its anchor and the item as served. */
function PointDetails({
  point,
  seriesItems,
  declarations,
  onShowLedgerCode,
}: {
  point: Point;
  seriesItems: readonly CadfItem[];
  declarations: ReadonlyMap<string, Declaration>;
  onShowLedgerCode: () => void;
}) {
  const { item } = point;
  const held = heldState(item, seriesItems);
  const anchor = item.evidence.anchor;
  const declaration = anchor ? declarations.get(anchor.contract_id) : undefined;
  const dims = dimensionsLabel(item.dimensions);
  return (
    <Accordion variant="contained">
      <Accordion.Item value="release">
        <Accordion.Control>Release and checks</Accordion.Control>
        <Accordion.Panel>
          <Facts
            rows={[
              ["Checks", pointProblems(point).join("\n") || "All pass"],
              [
                "Metric",
                <Code key="metric" style={{ boxDecorationBreak: "clone" }}>
                  <Breakable value={dims === "all" ? item.metric : `${item.metric} · ${dims}`} />
                </Code>,
              ],
              [
                "Snapshot",
                item.as_of === item.release.value_as_of ? null : formatValueInstant(item.as_of),
              ],
              ["Released", formatTimestamp(item.release.released_at)],
              ["Next release", held.nextRelease],
              ["Held", held.reason ?? "No"],
              [
                "Corrects",
                point.replaced.length > 0
                  ? point.replaced
                      .map((old) => `${formatValue(old.value, old.unit)} (${old.item_id})`)
                      .join("\n")
                  : null,
              ],
            ]}
          />
        </Accordion.Panel>
      </Accordion.Item>
      {anchor ? (
        <Accordion.Item value="anchor">
          <Accordion.Control>Anchor on Canton</Accordion.Control>
          <Accordion.Panel>
            <Text size="sm" c="dimmed" mb="xs">
              {ANCHOR_AS_SERVED}
            </Text>
            <Facts
              rows={[
                ["Record time", formatTimestamp(anchor.record_time)],
                ["Merkle root", <Code key="root">{shorten(anchor.merkle_root)}</Code>],
                ["Leaf", `${anchor.leaf_index} of ${anchor.tree_size}`],
                ["Contract", <Code key="contract">{shorten(anchor.contract_id)}</Code>],
                ["Update", <Code key="update">{shorten(anchor.update_id)}</Code>],
                ["Can check", declaration ? WHO_CAN_CHECK : null],
              ]}
            />
            <Group gap="md" mt="xs">
              <Anchor component="button" size="sm" onClick={onShowLedgerCode}>
                Show the code that checks it
              </Anchor>
              <Anchor href={LEDGER_CHECK_URL} size="sm">
                How to check on Canton
              </Anchor>
            </Group>
          </Accordion.Panel>
        </Accordion.Item>
      ) : null}
      <Accordion.Item value="raw">
        <Accordion.Control>
          {point.copies.length > 1 ? "Copies as served" : "Item as served"}
        </Accordion.Control>
        <Accordion.Panel>
          <Stack gap="xs">
            {point.copies.map((raw) => {
              const json = JSON.stringify(raw, null, 2);
              return (
                <Code key={json} block>
                  {json}
                </Code>
              );
            })}
          </Stack>
        </Accordion.Panel>
      </Accordion.Item>
      {point.replaced.length > 0 ? (
        <Accordion.Item value="replaced">
          <Accordion.Control>Item it replaced</Accordion.Control>
          <Accordion.Panel>
            <Text size="sm" c="dimmed" mb="xs">
              The publisher does not change or remove an item: the corrected one stays in the feed,
              still signed.
            </Text>
            <Stack gap="xs">
              {point.replaced.map((old) => (
                <Code key={old.item_id} block>
                  {JSON.stringify(old, null, 2)}
                </Code>
              ))}
            </Stack>
          </Accordion.Panel>
        </Accordion.Item>
      ) : null}
    </Accordion>
  );
}

/** The value and the date or period it is for, as a chart tooltip. */
function ChartTip({ when, exact, unit }: { when: string; exact: string; unit: string }) {
  return (
    <Paper withBorder shadow="md" p="xs">
      <Text size="xs" c="dimmed">
        {when}
      </Text>
      <Text size="sm">{formatValue(exact, unit)}</Text>
    </Paper>
  );
}

/**
 * A flow as bars (SPEC 9.6): one per distinct period, as wide as the time it
 * covers. Adding the bars gives the amount over their range; the time of a
 * held period is not counted again.
 */
function FlowChart({ points, unit }: { points: readonly Point[]; unit: string }) {
  const rows = flowBars(points, formatPeriod);
  return (
    <BarChart
      h={220}
      data={rows as FlowBarRow[]}
      dataKey="date"
      series={[{ name: "value", label: "Value", color: "indigo.5" }]}
      barChartProps={{ barCategoryGap: 0, barGap: 0 }}
      barProps={{
        // A period's bar starts on its first step and spans every step it covers.
        shape: (props: BarShapeProps) => {
          const span = (props.payload as FlowBarRow | undefined)?.span ?? 1;
          return (
            <Rectangle
              x={props.x + 1}
              y={props.y}
              width={Math.max(1, props.width * span - 2)}
              height={props.height}
              {...(props.fill !== undefined && { fill: props.fill })}
            />
          );
        },
      }}
      tooltipProps={{
        filterNull: false,
        content: ({ payload }) => {
          const row = payload?.[0]?.payload as FlowBarRow | undefined;
          if (!row?.period || row.exact === null) return null;
          return <ChartTip when={row.period} exact={row.exact} unit={unit} />;
        },
      }}
      xAxisProps={{
        padding: { left: 16, right: 16 },
        tickFormatter: (date: string) => formatStartTick(date.split("/")[0] ?? date),
      }}
      yAxisProps={{
        domain: zeroBasedDomain(points.filter((p) => p.effective).map((p) => Number(p.item.value))),
        tickFormatter: (n: number) => compactValue(n, unit),
        width: 56,
        allowDecimals: unit !== "count",
      }}
    />
  );
}

/** A metric's chart, its values by date and, for the picked date, the proof behind it. */
export function MetricDetail({
  series,
  declarations,
  onClose,
  onShowLedgerCode,
}: {
  series: Series | null;
  declarations: ReadonlyMap<string, Declaration>;
  onClose: () => void;
  onShowLedgerCode: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const phone = useMediaQuery("(max-width: 36em)");
  const points = series?.points ?? [];
  const point = points.find((p) => p.key === picked) ?? points.at(-1);
  const unit = series?.unit ?? "";
  const title = series ? (
    <>
      {series.name} {series.description ? <InfoTip>{series.description}</InfoTip> : null}
    </>
  ) : null;
  return (
    <Modal
      opened={series !== null}
      onClose={() => {
        setPicked(null);
        onClose();
      }}
      size="xl"
      fullScreen={phone}
      title={title}
    >
      <Stack gap="md">
        {series?.kind === "flow" && points.length > 0 ? (
          <FlowChart points={points} unit={unit} />
        ) : points.length > 1 ? (
          <AreaChart
            h={220}
            data={points.map((p) => ({
              // One x value per instant, labeled without the year.
              date: p.item.release.value_as_of,
              fullDate: formatValueInstant(p.item.release.value_as_of),
              value: p.effective ? Number(p.item.value) : null,
              // The exact decimal for the tooltip: Number() rounds large values.
              exact: p.item.value,
            }))}
            dataKey="date"
            series={[{ name: "value", label: "Value", color: "indigo.5" }]}
            curveType="linear"
            connectNulls={false}
            tooltipProps={{
              content: ({ payload }) => {
                const row = payload?.[0]?.payload as
                  | { fullDate: string; value: number | null; exact: string }
                  | undefined;
                if (!row || row.value === null) return null;
                return <ChartTip when={row.fullDate} exact={row.exact} unit={unit} />;
              },
            }}
            xAxisProps={{
              padding: { left: 16, right: 16 },
              tickFormatter: (instant: string) => formatValueTick(instant),
            }}
            yAxisProps={{
              domain: zeroBasedDomain(
                points.filter((p) => p.effective).map((p) => Number(p.item.value)),
              ),
              tickFormatter: (n: number) => compactValue(n, unit),
              width: 56,
              allowDecimals: unit !== "count",
            }}
          />
        ) : null}
        <ScrollArea.Autosize mah={220}>
          <Table highlightOnHover tabularNums>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{series?.kind === "flow" ? "Period" : "Date"}</Table.Th>
                <Table.Th ta="right">Value</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {[...points].reverse().map((p) => (
                <Table.Tr
                  key={p.key}
                  onClick={() => setPicked(p.key)}
                  fw={p === point ? 600 : 400}
                  style={{ cursor: "pointer" }}
                >
                  <Table.Td>
                    <UnstyledButton
                      fz="sm"
                      fw="inherit"
                      aria-pressed={p === point}
                      onClick={() => setPicked(p.key)}
                    >
                      {valueDate(p.item)}
                    </UnstyledButton>
                    {p.item.replaces ? (
                      <Text span size="xs" c="dimmed" ml="xs">
                        {p.replaced[0]
                          ? `corrected, was ${formatValue(p.replaced[0].value, p.replaced[0].unit)}`
                          : "corrected"}
                      </Text>
                    ) : null}
                  </Table.Td>
                  <Table.Td ta="right">
                    {p.effective ? (
                      formatValue(p.item.value, p.item.unit)
                    ) : (
                      <Text span size="sm" c={PROBLEM_COLOR}>
                        Not verified
                      </Text>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </ScrollArea.Autosize>
        {point ? (
          <div>
            <Text size="sm" fw={500} mb="xs">
              {valueDate(point.item)}
            </Text>
            <PointDetails
              point={point}
              seriesItems={series?.snapshots ?? []}
              declarations={declarations}
              onShowLedgerCode={onShowLedgerCode}
            />
          </div>
        ) : null}
      </Stack>
    </Modal>
  );
}
