/**
 * Runs the Code tab's Canton ledger snippet with `node` against the synthetic
 * example publisher and a fake Ledger JSON API that answers for the
 * declarations the example archive names.
 */
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import type { JsonObject } from "../../src/consumer/index.js";
import { BASE, type FakePublisher, fakePublisher } from "../../test/consumer/publisher";
import { cantonLedger } from "../src/lib/snippets";
import { consumerProject, runNode, serve } from "./examples";

const PARTICIPANT = "https://YOUR-PARTICIPANT.example.com";

let project: { dir: string; remove: () => Promise<void> } | undefined;

beforeAll(async () => {
  project = await consumerProject();
  await writeFile(join(project.dir, "canton-ledger.mjs"), cantonLedger(BASE, "example-equity"));
});

afterAll(async () => {
  await project?.remove();
});

/** The active contract a participant returns for each snapshot of `pub`'s archive, by contract id. */
function contractsOf(pub: FakePublisher): Map<string, JsonObject> {
  const discovery = pub.model.discovery;
  const archive = pub.model.archive;
  const publisher = (discovery.publisher as JsonObject).party_id;
  const out = new Map<string, JsonObject>();
  for (const s of archive.snapshots as JsonObject[]) {
    const d = s.declaration as JsonObject;
    out.set(String(d.contract_id), {
      templateId: d.template_id ?? null,
      createArgument: {
        publisher,
        observers: [],
        feedId: archive.feed_id ?? null,
        asOf: s.as_of ?? null,
        specVersion: "0.1",
        profiles: [],
        methodologyHash: s.methodology_sha256 ?? null,
        mode: "Root",
        merkleRoot: d.merkle_root ?? null,
        items: [],
        signingKeyId: s.signing_key_id ?? null,
        supersedes: d.supersedes ?? null,
      },
    });
  }
  return out;
}

/** A fake Ledger JSON API answering `/v2/events/events-by-contract-id` from `contracts`. */
async function fakeLedger(
  contracts: Map<string, JsonObject>,
): Promise<{ origin: string; requests: { path: string; contractId: string }[] }> {
  const requests: { path: string; contractId: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { contractId } = JSON.parse(body) as { contractId: string };
    requests.push({ path: req.url ?? "", contractId });
    const created = contracts.get(contractId);
    if (!created) {
      res.writeHead(404).end(JSON.stringify({ code: "CONTRACT_EVENTS_NOT_FOUND" }));
      return;
    }
    res.writeHead(200).end(JSON.stringify({ created: { createdEvent: created } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, requests };
}

async function scenario(
  change?: (contracts: Map<string, JsonObject>) => void,
  changeFeed?: (pub: FakePublisher) => void,
) {
  if (!project) throw new Error("no project");
  const pub = fakePublisher();
  changeFeed?.(pub);
  const feed = await serve(pub);
  onTestFinished(feed.close);
  const contracts = contractsOf(pub);
  change?.(contracts);
  const ledger = await fakeLedger(contracts);
  const run = await runNode(project.dir, "canton-ledger.mjs", feed.origin, {
    CADF_TEST_LEDGER_ORIGIN: ledger.origin,
    CADF_LEDGER_TOKEN: "test-token",
  });
  return { run, requests: ledger.requests, contracts };
}

describe("the Canton ledger snippet", () => {
  it("shows obvious placeholders for the participant and the party", () => {
    const code = cantonLedger("https://p.example", null);
    expect(code).toContain(`const LEDGER_API_URL = "${PARTICIPANT}/api/json-api";`);
    expect(code).toContain('const READ_AS_PARTY = "YOUR-OBSERVER-PARTY::1220...";');
    expect(code).toContain('from "@fairmint/cadf/validate"');
  });

  it("confirms every archived declaration on the ledger", async () => {
    const { run, requests, contracts } = await scenario();
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("2026-12-31 r1: on Canton and matches");
    expect(run.stdout).toContain("2026-12-31 r2: on Canton and matches");
    expect(requests.map((r) => r.contractId).sort()).toEqual([...contracts.keys()].sort());
    expect(new Set(requests.map((r) => r.path))).toEqual(
      new Set(["/api/json-api/v2/events/events-by-contract-id"]),
    );
  });

  it("fails a declaration whose root differs from the archive, and one that is not there", async () => {
    const { run } = await scenario((contracts) => {
      const [first, second] = [...contracts.keys()];
      const created = contracts.get(first ?? "");
      if (!created || !second) throw new Error("the example archive has two snapshots");
      (created.createArgument as JsonObject).merkleRoot = "0".repeat(64);
      contracts.delete(second);
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/r1 \(.*\): wrong root: ledger has 0{64}/);
    expect(run.stderr).toMatch(/r2 \(.*\): no such declaration on the ledger/);
  });

  it("fails an item the feed serves altered, though its archive and declaration match", async () => {
    const { run } = await scenario(undefined, (pub) => {
      const [item] = pub.model.items;
      if (!item) throw new Error("the example feed has items");
      item.value = "999999";
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/item .+ \((rejected|pending)\): /);
  });
});
