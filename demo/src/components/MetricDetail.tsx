import { AreaChart } from "@mantine/charts";
import {
  Accordion,
  Code,
  Modal,
  Paper,
  ScrollArea,
  Spoiler,
  Stack,
  Table,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { type ReactNode, useState } from "react";
import { ANCHOR_AS_SERVED } from "../lib/canton";
import { compactValue, formatDate, formatTimestamp, formatValue, heldState } from "../lib/format";
import type { Point, Series } from "../lib/series";
import { CHECK_NAMES } from "../lib/session";

const CHECK_WORD = { pass: "Pass", fail: "Fail", skipped: "Not checked" } as const;

/** Label and value rows. */
function Facts({ rows }: { rows: readonly [string, ReactNode][] }) {
  return (
    <Table variant="vertical" layout="fixed" fz="sm">
      <Table.Tbody>
        {rows.map(([label, value]) => (
          <Table.Tr key={label}>
            <Table.Th w={150}>{label}</Table.Th>
            <Table.Td style={{ overflowWrap: "anywhere" }}>{value}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

/** Everything about one value: its release, its checks, its anchor and the item as served. */
function PointDetails({ point }: { point: Point }) {
  const { item, verification } = point;
  const held = heldState(item);
  const anchor = item.evidence.anchor;
  const archive = !point.archiveChecked
    ? "skipped"
    : point.archiveProblems.length === 0
      ? "pass"
      : "fail";
  return (
    <Accordion variant="contained" mt="md">
      <Accordion.Item value="release">
        <Accordion.Control>Release</Accordion.Control>
        <Accordion.Panel>
          <Facts
            rows={[
              ["Value as of", formatDate(item.release.value_as_of)],
              ["Released", formatTimestamp(item.release.released_at)],
              ["Next release", held.nextRelease],
              ...(held.reason ? [["Held", held.reason] as [string, ReactNode]] : []),
              ["Rules", item.privacy.suppression],
            ]}
          />
        </Accordion.Panel>
      </Accordion.Item>
      <Accordion.Item value="checks">
        <Accordion.Control>Checks</Accordion.Control>
        <Accordion.Panel>
          <Facts
            rows={[
              ...CHECK_NAMES.map((name): [string, ReactNode] => [
                name,
                CHECK_WORD[verification.checks[name].status],
              ]),
              ["archive", CHECK_WORD[archive]],
            ]}
          />
        </Accordion.Panel>
      </Accordion.Item>
      {anchor ? (
        <Accordion.Item value="anchor">
          <Accordion.Control>Anchor</Accordion.Control>
          <Accordion.Panel>
            <Text size="xs" c="dimmed" mb="xs">
              {ANCHOR_AS_SERVED}
            </Text>
            <Facts
              rows={[
                ["Record time", formatTimestamp(anchor.record_time)],
                ["Merkle root", <Code key="root">{anchor.merkle_root}</Code>],
                ["Leaf", `${anchor.leaf_index} of ${anchor.tree_size}`],
                ["Contract", <Code key="contract">{anchor.contract_id}</Code>],
                ["Update", <Code key="update">{anchor.update_id}</Code>],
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

/** A word beside a date: a corrected value, a held one, or one whose held state is unknown. */
function note(point: Point): string | null {
  if (point.item.replaces) return "corrected";
  const { held } = heldState(point.item);
  return held === null ? "held state unknown" : held ? "held" : null;
}

/** A metric's chart, its values by date and, for the picked date, the proof behind it. */
export function MetricDetail({ series, onClose }: { series: Series | null; onClose: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const points = series?.points ?? [];
  const point = points.find((p) => p.item.item_id === picked) ?? points.at(-1);
  const unit = series?.unit ?? "";
  const close = () => {
    setPicked(null);
    onClose();
  };
  return (
    <Modal opened={series !== null} onClose={close} size="xl" title={series?.name}>
      <Stack gap="md">
        {series?.description ? (
          <Spoiler maxHeight={44} showLabel="More" hideLabel="Less">
            <Text size="sm" c="dimmed">
              {series.description}
            </Text>
          </Spoiler>
        ) : null}
        <AreaChart
          h={220}
          // `value` is plotted (a float); the tooltip shows `exact`, the served decimal string.
          data={points.map((p) => ({
            date: formatDate(p.item.as_of),
            value: Number(p.item.value),
            exact: p.item.value,
          }))}
          dataKey="date"
          series={[{ name: "value", label: series?.name ?? "", color: "indigo.6" }]}
          curveType="monotone"
          gridAxis="y"
          xAxisProps={{ minTickGap: 24 }}
          tooltipProps={{
            content: ({ label, payload }) => {
              const exact = (payload?.[0]?.payload as { exact?: string } | undefined)?.exact;
              return exact === undefined ? null : (
                <Paper withBorder shadow="sm" px="sm" py={6}>
                  <Text size="xs" c="dimmed">
                    {label}
                  </Text>
                  <Text size="sm" fw={500}>
                    {formatValue(exact, unit)}
                  </Text>
                </Paper>
              );
            },
          }}
          yAxisProps={{ tickFormatter: (n: number) => compactValue(n, unit), width: 56 }}
        />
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
                  {...(p === point ? { bg: "var(--mantine-primary-color-light)" } : {})}
                >
                  <Table.Td>
                    <UnstyledButton
                      onClick={() => setPicked(p.item.item_id)}
                      fz="sm"
                      aria-pressed={p === point}
                    >
                      {formatDate(p.item.as_of)}
                    </UnstyledButton>
                    {note(p) ? (
                      <Text span size="xs" c="dimmed" ml="xs">
                        {note(p)}
                      </Text>
                    ) : null}
                  </Table.Td>
                  <Table.Td ta="right">{formatValue(p.item.value, p.item.unit)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </ScrollArea.Autosize>
        {point ? <PointDetails point={point} /> : null}
      </Stack>
    </Modal>
  );
}
