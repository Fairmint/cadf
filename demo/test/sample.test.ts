import { createTestFeed, type TestFeed } from "@fairmint/cadf/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  type Port,
  SAMPLE_BASE_URL,
  SAMPLE_METRIC,
  SAMPLE_SNAPSHOTS,
  SampleClient,
  serveSample,
} from "../src/lib/sample";
import { buildSeries, heldNow } from "../src/lib/series";
import { ConsumerSession } from "../src/lib/session";
import { storeStatus } from "../src/lib/status";
import { sampleOutcome } from "../src/lib/useConsumer";

const open: SampleClient[] = [];
afterEach(() => {
  for (const client of open.splice(0)) client.stop();
});

/** The page's client and the worker's end, joined by a message channel as a worker's are. */
function connect(create: () => Promise<TestFeed>): SampleClient {
  const { port1, port2 } = new MessageChannel();
  port1.start();
  port2.start();
  serveSample(port1 as Port, create);
  const client = new SampleClient(port2 as Port, () => port2.close());
  open.push(client);
  return client;
}

const sampleOf = (snapshots: number) =>
  connect(() => createTestFeed({ snapshots, baseUrl: SAMPLE_BASE_URL }));

async function reader(client: SampleClient) {
  const session = new ConsumerSession(SAMPLE_BASE_URL, null, client.fetch);
  await session.run("first");
  return session;
}

const pointOf = (session: ConsumerSession) =>
  buildSeries(session.records, session.effectiveCopies(), session.methodologyDocs)
    .find((s) => s.points.some((p) => p.item.metric === SAMPLE_METRIC))
    ?.points.at(-1);

describe("the sample feed", () => {
  it("verifies as a publisher's feed does, with a chart's worth of values", async () => {
    const session = await reader(sampleOf(SAMPLE_SNAPSHOTS));
    expect(session.runs[0]?.outcome).toBe("ok");
    expect(storeStatus(session)).toEqual({ tone: "ok", count: session.records.length });
    const series = buildSeries(session.records, session.effectiveCopies(), session.methodologyDocs);
    expect(series.map((s) => s.points.length)).toContain(SAMPLE_SNAPSHOTS);
    // The quarterly ones repeat their first release, which the page explains.
    expect(series.filter(heldNow).map((s) => s.name)).toEqual(["Valuation", "Holders"]);
    // The body is empty on a 304, which a Response takes only as null.
    await session.run("again");
    expect((await session.run("again")).outcome).toBe("ok");
  });

  it("rejects an altered item, visibly, and keeps the signed value", async () => {
    const client = sampleOf(2);
    const session = await reader(client);
    const change = await client.tamper();
    expect(change).toMatchObject({ kind: "tampered", asOf: "2027-01-02T00:00:00Z", before: "41" });
    expect(change.after).toBe("410");
    const run = await session.run("replay");
    expect(run.steps.find((s) => s.id === "verify")?.status).toBe("fail");
    expect(storeStatus(session)).toEqual({ tone: "fail", count: 1 });
    expect(sampleOutcome(change, session)).toMatchObject({ shown: "41", rejected: 1 });
    // The card's value, with the altered copy beside it.
    const point = pointOf(session);
    expect(point?.effective).toBe(true);
    expect(point?.item.value).toBe("41");
    expect(point?.copies.map((c) => c.value).sort()).toEqual(["41", "410"]);
  });

  it("applies a correction on the next poll and leads back to the item it replaced", async () => {
    const client = sampleOf(2);
    const session = await reader(client);
    const change = await client.correct();
    expect(change).toMatchObject({ kind: "corrected", before: "41", after: "44" });
    expect((await session.run("again")).outcome).toBe("ok");
    expect(sampleOutcome(change, session)).toMatchObject({ shown: "44", rejected: 0 });
    const point = pointOf(session);
    expect(point?.item.value).toBe("44");
    expect(point?.replaced.map((i) => [i.item_id, i.value])).toEqual([
      [point?.item.replaces, "41"],
    ]);
    expect(storeStatus(session).tone).toBe("ok");
  });

  it("applies a correction after an item was altered, and the other way round", async () => {
    const client = sampleOf(2);
    const session = await reader(client);
    await client.tamper();
    await session.run("replay");
    const corrected = await client.correct();
    await session.run("again");
    expect(sampleOutcome(corrected, session)).toMatchObject({ shown: "44", rejected: 1 });
    const tampered = await client.tamper();
    expect(tampered).toMatchObject({ before: "44", after: "440" });
    await session.run("replay");
    expect(sampleOutcome(tampered, session)).toMatchObject({ shown: "44", rejected: 2 });
  });

  it("fails every call when the feed cannot start or was closed", async () => {
    const broken = connect(() => Promise.reject(new Error("no crypto")));
    await expect(broken.fetch(SAMPLE_BASE_URL, { method: "GET", headers: {} })).rejects.toThrow(
      "no crypto",
    );
    await expect(broken.tamper()).rejects.toThrow("no crypto");

    // Never answers: closing it must settle what waits.
    const silent = connect(() => new Promise(() => {}));
    const waiting = silent.correct();
    silent.stop("closed");
    await expect(waiting).rejects.toThrow("closed");
    await expect(silent.tamper()).rejects.toThrow("closed");
  });
});
