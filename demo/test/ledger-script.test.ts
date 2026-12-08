/**
 * Runs the Code tab's Canton ledger snippet with `node` against the synthetic
 * example publisher and a fake Ledger JSON API that answers for the
 * declarations the example archive names, as active contracts.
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
/** The example log's head: the correction's declaration, which advanced the first. */
const HEAD = "009c75ddfc274a225656f7ff5e7447e62dde53a0f5519116177056b501d69899ad";
const PREVIOUS = "00fb3d420dd5fceebb34d42aace05082be82e978a9368589da535d90a937d84d42";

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
        specVersion: "0.2",
        profiles: [],
        methodologyHash: s.methodology_sha256 ?? null,
        mode: "Root",
        merkleRoot: d.merkle_root ?? null,
        items: [],
        signingKeyId: s.signing_key_id ?? null,
        supersedes: d.supersedes ?? null,
        history: d.history ?? null,
      },
    });
  }
  return out;
}

/**
 * A fake Ledger JSON API answering `/v2/events/events-by-contract-id` from
 * `contracts`; a contract id in `archived` answers with its archive event too.
 */
async function fakeLedger(
  contracts: Map<string, JsonObject>,
  archived: ReadonlySet<string>,
): Promise<{ origin: string; requests: { path: string; contractId: string }[] }> {
  const requests: { path: string; contractId: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url ?? "";
    // The consumer lists the feed's active declarations for its fork check.
    if (path.endsWith("/v2/state/ledger-end")) {
      requests.push({ path, contractId: "" });
      res.writeHead(200).end(JSON.stringify({ offset: 42 }));
      return;
    }
    if (path.endsWith("/v2/state/active-contracts")) {
      requests.push({ path, contractId: "" });
      const active = [...contracts]
        .filter(([id]) => !archived.has(id))
        .map(([contractId, created]) => ({
          contractEntry: { JsActiveContract: { createdEvent: { contractId, ...created } } },
        }));
      res.writeHead(200).end(JSON.stringify(active));
      return;
    }
    const { contractId } = JSON.parse(body) as { contractId: string };
    requests.push({ path, contractId });
    const created = contracts.get(contractId);
    if (!created) {
      res.writeHead(404).end(JSON.stringify({ code: "CONTRACT_EVENTS_NOT_FOUND" }));
      return;
    }
    const archive = archived.has(contractId)
      ? { archived: { archivedEvent: { contractId, templateId: created.templateId } } }
      : {};
    res.writeHead(200).end(JSON.stringify({ created: { createdEvent: created }, ...archive }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, requests };
}

async function scenario(
  change?: (contracts: Map<string, JsonObject>, archived: Set<string>) => void,
  changeFeed?: (pub: FakePublisher) => void,
) {
  if (!project) throw new Error("no project");
  const pub = fakePublisher();
  changeFeed?.(pub);
  const feed = await serve(pub);
  onTestFinished(feed.close);
  const contracts = contractsOf(pub);
  const archived = new Set<string>();
  change?.(contracts, archived);
  const ledger = await fakeLedger(contracts, archived);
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

  it("confirms the head on the ledger, which commits to every snapshot", async () => {
    const { run, requests } = await scenario();
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`head ${HEAD}: on Canton, active, log of 2 entries`);
    expect(run.stdout).toContain("2026-12-31 r1: entry 0 of the head's log");
    expect(run.stdout).toContain("2026-12-31 r2: entry 1 of the head's log");
    // The head, then its previous (VERIFY route A step 3), which must hold a prefix of its log.
    expect(requests.filter((r) => r.contractId)).toEqual([
      { path: "/api/json-api/v2/events/events-by-contract-id", contractId: HEAD },
      { path: "/api/json-api/v2/events/events-by-contract-id", contractId: PREVIOUS },
    ]);
  });

  it("fails a head whose log differs from the served one", async () => {
    const { run } = await scenario((contracts) => {
      const head = contracts.get(HEAD)?.createArgument as JsonObject;
      head.history = { ...(head.history as JsonObject), root: "0".repeat(64) };
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/history log: history \(.*0{64}.*\) is not the served/);
  });

  it("fails a head that is archived or not on the ledger", async () => {
    const archived = await scenario((_, gone) => gone.add(HEAD));
    expect(archived.run.code).toBe(1);
    expect(archived.run.stderr).toMatch(/history log: .*the head is archived/);
    const missing = await scenario((contracts) => contracts.delete(HEAD));
    expect(missing.run.code).toBe(1);
    expect(missing.run.stderr).toMatch(/history log: .*the head is not on the ledger/);
  });

  it("checks each declaration of a feed that keeps every one active", async () => {
    const { run, requests, contracts } = await scenario(
      (contracts) => {
        const [first] = [...contracts.keys()];
        const created = contracts.get(first ?? "");
        if (!created) throw new Error("the example archive has two snapshots");
        (created.createArgument as JsonObject).merkleRoot = "0".repeat(64);
      },
      (pub) => {
        const [feed] = pub.model.discovery.feeds as JsonObject[];
        if (!feed) throw new Error("the example discovery lists a feed");
        feed.history = "keep-active";
        delete feed.log_url;
        for (const s of pub.model.archive.snapshots as JsonObject[]) {
          const d = s.declaration as JsonObject;
          delete d.log_index;
          delete d.history;
          delete s.log_proof;
          delete s.consistency_proof;
        }
      },
    );
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/r1 \(.*\): wrong root: ledger has 0{64}/);
    expect(run.stdout).toContain("2026-12-31 r2: on Canton and matches");
    expect(requests.map((r) => r.contractId).sort()).toEqual([...contracts.keys()].sort());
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
