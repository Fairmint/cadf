import type { Discovery, DiscoveryFeed, MethodologyFetch } from "@fairmint/cadf/consumer";
import { useId, useState } from "react";
import {
  describeMetric,
  dimensionsLabel,
  formatTimestamp,
  formatValue,
  heldState,
  plural,
  shorten,
} from "../lib/format";
import { buildReport, failedSnapshots, type SnapshotView } from "../lib/reports";
import { CHECK_NAMES, checkCoverage, type ItemRecord } from "../lib/session";
import { Badge, Callout, CheckBadge, Fact, Hash } from "./ui";

type Methodologies = ReadonlyMap<string, MethodologyFetch>;

function snapshotAnchor(contractId: string | null, asOf: string): string {
  return `snapshot-${(contractId ?? asOf).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24)}`;
}

function verifiedOf(record: ItemRecord): boolean {
  return record.verification.ok && record.archiveChecked && record.archiveProblems.length === 0;
}

function PublisherCard({
  discovery,
  feed,
  methodologies,
}: {
  readonly discovery: Discovery;
  readonly feed: DiscoveryFeed;
  readonly methodologies: Methodologies;
}) {
  const doc = discovery.document;
  const m = methodologies.get(feed.methodology_url);
  const methodology = m?.ok ? m.methodology : null;
  return (
    <section className="card" aria-labelledby="publisher-title">
      <div className="card-head">
        <h3 id="publisher-title" className="card-title">
          {feed.title}
        </h3>
        <div className="badges">
          <Badge tone="info">{doc.network}</Badge>
          <Badge tone="muted">CADF {doc.spec_version}</Badge>
          <Badge tone="muted">{feed.mode} mode</Badge>
        </div>
      </div>
      <dl className="facts">
        <Fact label="Publisher">
          {doc.publisher.display_name}
          <br />
          <Hash value={doc.publisher.party_id} keep={14} />
        </Fact>
        <Fact label="Feed id">
          <code>{feed.feed_id}</code>
        </Fact>
        <Fact label="Profiles">{feed.profiles.join(", ")}</Fact>
        <Fact label="Methodology">
          <a href={feed.methodology_url} target="_blank" rel="noreferrer">
            {methodology?.name ?? feed.methodology_url}
          </a>
        </Fact>
        <Fact label="Declaration template">
          <code>{doc.declaration_template.package_name}</code>
          <br />
          <code>{doc.declaration_template.template}</code>
          {doc.declaration_template.package_id ? (
            <>
              <br />
              package <Hash value={doc.declaration_template.package_id} />
            </>
          ) : null}
        </Fact>
        <Fact label="Signing keys">
          {doc.signing_keys.map((k) => (
            <span key={k.key_id} className="block">
              <code>{k.key_id}</code> ({k.status}, from {k.valid_from.slice(0, 10)})
            </span>
          ))}
        </Fact>
      </dl>
      {methodology?.description ? (
        <details className="anchor-details">
          <summary>What the methodology says</summary>
          <p className="muted">{methodology.description}</p>
        </details>
      ) : null}
    </section>
  );
}

function ItemRow({
  record,
  methodologies,
  effective,
  replacedBy,
}: {
  readonly record: SnapshotView["items"][number];
  readonly methodologies: Methodologies;
  readonly effective: boolean;
  readonly replacedBy: string | null;
}) {
  const { item, verification } = record;
  const m = methodologies.get(item.evidence.methodology);
  const info = describeMetric(item.metric, m?.ok ? m.methodology : null);
  const held = heldState(item);
  const anchor = item.evidence.anchor;
  const archiveStatus = !record.archiveChecked
    ? "skipped"
    : record.archiveProblems.length === 0
      ? "pass"
      : "fail";
  return (
    <tr data-item-id={item.item_id} data-key={record.key}>
      <th scope="row" data-label="Metric">
        <span className="metric-name">{info.name}</span>
        <code className="metric-key">
          {item.metric}
          {Object.keys(item.dimensions).length > 0 ? ` · ${dimensionsLabel(item.dimensions)}` : ""}
        </code>
        {info.description ? (
          <span className="metric-description" title={info.description}>
            {info.description}
          </span>
        ) : null}
      </th>
      <td data-label="Value">
        <span className="value">{formatValue(item.value, item.unit)}</span>
        <span className="badges">
          {held.held === null ? (
            <Badge tone="muted">held: unknown</Badge>
          ) : held.held ? (
            <Badge tone="warn">held</Badge>
          ) : (
            <Badge tone="ok">released</Badge>
          )}
          {effective ? (
            <Badge tone="ok">effective</Badge>
          ) : (
            <Badge tone="muted">not effective</Badge>
          )}
        </span>
        {held.reason ? <span className="small">{held.reason}</span> : null}
        {item.replaces ? (
          <span className="small">
            corrects <Hash value={item.replaces} keep={16} />
          </span>
        ) : null}
        {replacedBy ? (
          <span className="small warn-text">
            corrected by <Hash value={replacedBy} keep={16} />
          </span>
        ) : null}
        {record.outcome === "conflict" ? (
          <span className="small fail-text">conflict: this id was served with other bytes</span>
        ) : null}
      </td>
      <td data-label="Release">
        <dl className="release">
          <dt>value as of</dt>
          <dd>{item.release.value_as_of}</dd>
          <dt>released</dt>
          <dd>{formatTimestamp(item.release.released_at)}</dd>
          <dt>next release</dt>
          <dd>≥ {held.nextRelease}</dd>
          <dt>rules</dt>
          <dd>{item.privacy.suppression}</dd>
        </dl>
      </td>
      <td data-label="Checks">
        <span className="checks">
          {CHECK_NAMES.map((name) => (
            <CheckBadge
              key={name}
              label={name}
              status={verification.checks[name].status}
              problems={verification.checks[name].problems}
            />
          ))}
          <CheckBadge label="archive" status={archiveStatus} problems={record.archiveProblems} />
        </span>
        {anchor ? (
          <span className="small muted">
            leaf {anchor.leaf_index} of {anchor.tree_size}
          </span>
        ) : null}
      </td>
    </tr>
  );
}

function SnapshotCard({
  snapshot,
  methodologies,
  effectiveIds,
  replacedBy,
  heldOnly,
}: {
  readonly snapshot: SnapshotView;
  readonly methodologies: Methodologies;
  readonly effectiveIds: ReadonlySet<string>;
  readonly replacedBy: ReadonlyMap<string, string>;
  readonly heldOnly: boolean;
}) {
  const titleId = useId();
  const items = heldOnly
    ? snapshot.items.filter((r) => heldState(r.item).held === true)
    : snapshot.items;
  const heldCount = snapshot.items.filter((r) => heldState(r.item).held === true).length;
  const verified = snapshot.items.filter(verifiedOf).length;
  return (
    <section
      className="card snapshot"
      id={snapshotAnchor(snapshot.contractId, snapshot.asOf)}
      aria-labelledby={titleId}
    >
      <div className="card-head">
        <div>
          <h4 id={titleId} className="card-title">
            Revision {snapshot.revision ?? "?"}
            {snapshot.supersedes ? " (correction)" : ""}
          </h4>
          <p className="small muted">
            as of {snapshot.asOf} · {plural(snapshot.items.length, "item")} · {heldCount} held ·{" "}
            {verified} verified
          </p>
        </div>
        <div className="badges">
          <Badge tone="muted" title="This page does not read the Canton ledger">
            – declaration not checked on Canton
          </Badge>
          {snapshot.archiveOk === null ? (
            <Badge tone="muted">archive not checked</Badge>
          ) : snapshot.archiveOk ? (
            <Badge tone="ok">✓ archive root rebuilt</Badge>
          ) : (
            <Badge tone="fail" title={snapshot.archiveProblems.join("; ")}>
              ✗ archive check failed
            </Badge>
          )}
        </div>
      </div>
      <details className="anchor-details">
        <summary>Anchor on Canton</summary>
        <p className="small muted">
          As the feed serves it. This page does not read the ledger, so none of these values is
          checked on Canton.
        </p>
        <dl className="facts">
          <Fact label="Declaration contract">
            {snapshot.contractId ? <Hash value={snapshot.contractId} /> : "none"}
          </Fact>
          <Fact label="Update id">
            {snapshot.updateId ? <Hash value={snapshot.updateId} /> : "none"}
          </Fact>
          <Fact label="Record time">{snapshot.recordTime ?? "none"}</Fact>
          <Fact label="Mode">{snapshot.mode ?? "none"}</Fact>
          <Fact label="Merkle root">
            {snapshot.merkleRoot ? <Hash value={snapshot.merkleRoot} /> : "none"}
          </Fact>
          <Fact label="Tree size">
            {snapshot.treeSize ? `${snapshot.treeSize} leaves` : "none"}
          </Fact>
          <Fact label="Supersedes">
            {snapshot.supersedes ? (
              <a href={`#${snapshotAnchor(snapshot.supersedes, "")}`}>
                {shorten(snapshot.supersedes, 8)}
              </a>
            ) : (
              "nothing (revision 1)"
            )}
          </Fact>
        </dl>
        {snapshot.archiveProblems.length > 0 ? (
          <ul className="problems">
            {snapshot.archiveProblems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : null}
      </details>
      {items.length === 0 ? (
        <p className="muted small">No held items in this snapshot.</p>
      ) : (
        <div className="table-wrap">
          <table className="items">
            <caption className="visually-hidden">
              Items of revision {snapshot.revision ?? "?"} as of {snapshot.asOf}
            </caption>
            <thead>
              <tr>
                <th scope="col" className="col-metric">
                  Metric
                </th>
                <th scope="col" className="col-value">
                  Value
                </th>
                <th scope="col" className="col-release">
                  Release
                </th>
                <th scope="col">Checks</th>
              </tr>
            </thead>
            <tbody>
              {items.map((record) => (
                <ItemRow
                  key={record.key}
                  record={record}
                  methodologies={methodologies}
                  effective={effectiveIds.has(record.item.item_id) && record.outcome === "added"}
                  replacedBy={replacedBy.get(record.item.item_id) ?? null}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function ReportsPanel({
  discovery,
  feed,
  records,
  archives,
  methodologies,
  effectiveIds,
  replacedBy,
}: {
  readonly discovery: Discovery | null;
  readonly feed: DiscoveryFeed | null;
  readonly records: readonly ItemRecord[];
  readonly archives: Parameters<typeof buildReport>[1];
  readonly methodologies: Methodologies;
  readonly effectiveIds: ReadonlySet<string>;
  readonly replacedBy: ReadonlyMap<string, string>;
}) {
  const [heldOnly, setHeldOnly] = useState(false);
  if (!discovery || !feed)
    return <p className="muted">Run the integration first: the reports are what it stored.</p>;
  const report = buildReport(records, archives);
  const total = records.length;
  const verified = records.filter(verifiedOf).length;
  const archiveFailures = failedSnapshots(report);
  const heldStates = report.dates
    .flatMap((d) => d.snapshots.flatMap((s) => s.items))
    .map((r) => heldState(r.item).held);
  const held = heldStates.filter((h) => h === true).length;
  const released = heldStates.filter((h) => h === false).length;
  const unknown = heldStates.length - held - released;
  const conflicts = records.filter((r) => r.outcome === "conflict").length;
  const { notRun, ranOnAll: passedChecks } = checkCoverage(records.map((r) => r.verification));
  return (
    <div className="stack">
      {total === 0 ? (
        <Callout tone="muted" title="No items yet">
          Discovery answered, but the feed has published no snapshot.
        </Callout>
      ) : verified === total && conflicts === 0 && archiveFailures === 0 ? (
        <Callout
          tone={notRun.length > 0 ? "warn" : "ok"}
          title={`${plural(total, "item")} in ${plural(report.dates.length, "date")}: ${notRun.length > 0 ? "no check failed" : "all verified"}`}
        >
          {notRun.length > 0
            ? `No check failed, but ${notRun.join(", ")} did not run on every item. Every other check passed: `
            : "Every item's "}
          {passedChecks.join(", ")}; every snapshot root rebuilds from the archive, and every item
          is the archive's item at its leaf.
        </Callout>
      ) : (
        <Callout
          tone="fail"
          title={`${plural(total - verified, "item")} of ${total} not verified${conflicts > 0 ? `, ${plural(conflicts, "conflict")}` : ""}${archiveFailures > 0 ? `, ${plural(archiveFailures, "snapshot")} failed the archive check` : ""}`}
        >
          A consumer keeps such items out of what it uses. Hover a red badge for the reason.
        </Callout>
      )}
      <PublisherCard discovery={discovery} feed={feed} methodologies={methodologies} />
      <div className="toolbar between">
        <p className="small">
          {held} held and {released} released item{released === 1 ? "" : "s"}
          {unknown > 0 ? ` (${unknown} unknown)` : ""}. A held item repeats its last released value
          (SPEC 4.2): an old “value as of” means “not released since”, never “no activity”.
        </p>
        <label className="switch">
          <input
            type="checkbox"
            checked={heldOnly}
            onChange={(e) => setHeldOnly(e.currentTarget.checked)}
          />
          Held items only
        </label>
      </div>
      {report.unreadable.length > 0 ? (
        <Callout tone="fail" title="Items that failed the served-item schema">
          <ul className="problems">
            {report.unreadable.map((r) => (
              <li key={r.key}>
                <code>{r.key}</code>: {r.verification.checks.schema.problems[0]}
              </li>
            ))}
          </ul>
        </Callout>
      ) : null}
      {report.dates.map((d) => (
        <section key={d.date} className="date-group" aria-labelledby={`date-${d.date}`}>
          <div className="date-head">
            <h3 id={`date-${d.date}`}>Snapshot {d.date}</h3>
            {d.archiveUrl ? (
              <a className="small" href={d.archiveUrl} target="_blank" rel="noreferrer">
                archive document
              </a>
            ) : null}
          </div>
          {d.snapshots.map((s) => (
            <SnapshotCard
              key={s.key}
              snapshot={s}
              methodologies={methodologies}
              effectiveIds={effectiveIds}
              replacedBy={replacedBy}
              heldOnly={heldOnly}
            />
          ))}
        </section>
      ))}
    </div>
  );
}
