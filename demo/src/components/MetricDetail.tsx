import { AreaChart } from "@mantine/charts";
import { Accordion, Code, Modal, ScrollArea, Stack, Table, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { type ReactNode, useState } from "react";
import {
  compactValue,
  formatDate,
  formatDay,
  formatTimestamp,
  formatValue,
  heldState,
  shorten,
} from "../lib/format";
import type { Point, Series } from "../lib/series";
import { CHECK_NAMES } from "../lib/session";
import { InfoTip } from "./InfoTip";

/** Label and value rows. */
function Facts({ rows }: { rows: readonly [string, ReactNode][] }) {
  return (
    <Table variant="vertical" layout="fixed" fz="sm">
      <Table.Tbody>
        {rows.map(([label, value]) => (
          <Table.Tr key={label}>
            <Table.Th w={120}>{label}</Table.Th>
            <Table.Td style={{ overflowWrap: "anywhere" }}>{value}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/** "All pass", or what did not: the checks that failed or did not run, the archive, a conflict. */
function checksText(point: Point): string {
  const notPassed: string[] = CHECK_NAMES.filter(
    (name) => point.verification.checks[name].status !== "pass",
  );
  if (!point.archiveChecked || point.archiveProblems.length > 0) notPassed.push("archive");
  if (notPassed.length > 0) return `Did not pass: ${notPassed.join(", ")}`;
  return point.effective ? "All pass" : "All pass, but another copy was served with other bytes";
}

/** Everything about one value: its release and checks, its anchor and the item as served. */
function PointDetails({ point }: { point: Point }) {
  const { item } = point;
  const held = heldState(item);
  const anchor = item.evidence.anchor;
  return (
    <Accordion variant="contained">
      <Accordion.Item value="release">
        <Accordion.Control>Release and checks</Accordion.Control>
        <Accordion.Panel>
          <Facts
            rows={[
              ["Checks", checksText(point)],
              ["Snapshot", formatDate(item.as_of)],
              ["Released", formatTimestamp(item.release.released_at)],
              ["Next release", formatDate(held.nextRelease)],
              ["Held", held.reason ?? "No"],
            ]}
          />
        </Accordion.Panel>
      </Accordion.Item>
      {anchor ? (
        <Accordion.Item value="anchor">
          <Accordion.Control>Anchor on Canton</Accordion.Control>
          <Accordion.Panel>
            <Facts
              rows={[
                ["Record time", formatTimestamp(anchor.record_time)],
                ["Merkle root", <Code key="root">{shorten(anchor.merkle_root)}</Code>],
                ["Leaf", `${anchor.leaf_index} of ${anchor.tree_size}`],
                ["Contract", <Code key="contract">{shorten(anchor.contract_id)}</Code>],
                ["Update", <Code key="update">{shorten(anchor.update_id)}</Code>],
              ]}
            />
          </Accordion.Panel>
        </Accordion.Item>
      ) : null}
      <Accordion.Item value="raw">
        <Accordion.Control>Item as served</Accordion.Control>
        <Accordion.Panel>
          <Code block>{JSON.stringify(point.raw, null, 2)}</Code>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

/** A metric's chart, its values by date and, for the picked date, the proof behind it. */
export function MetricDetail({ series, onClose }: { series: Series | null; onClose: () => void }) {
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
    <Modal opened={series !== null} onClose={onClose} size="xl" fullScreen={phone} title={title}>
      <Stack gap="md">
        {points.length > 1 ? (
          <AreaChart
            h={220}
            data={points.map((p) => ({
              date: formatDay(p.item.release.value_as_of),
              value: p.effective ? Number(p.item.value) : null,
            }))}
            dataKey="date"
            series={[{ name: "value", label: "Value", color: "blue.6" }]}
            curveType="linear"
            connectNulls={false}
            valueFormatter={(n) => formatValue(String(n), unit)}
            xAxisProps={{ padding: { left: 16, right: 16 } }}
            yAxisProps={{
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
                <Table.Th>Date</Table.Th>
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
                    {formatDate(p.item.release.value_as_of)}
                    {p.item.replaces ? (
                      <Text span size="xs" c="dimmed" ml="xs">
                        corrected
                      </Text>
                    ) : null}
                  </Table.Td>
                  <Table.Td ta="right">
                    {p.effective ? (
                      formatValue(p.item.value, p.item.unit)
                    ) : (
                      <Text span size="sm" c="red">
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
              {formatDate(point.item.release.value_as_of)}
            </Text>
            <PointDetails point={point} />
          </div>
        ) : null}
      </Stack>
    </Modal>
  );
}
