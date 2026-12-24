/** Operator requests and the files they are kept in, across a stop at any point. */
import { describe, expect, it } from "vitest";
import { ManualClock } from "../../src/publisher/index.js";
import { FileCorrectionQueue, readCorrections } from "../../src/service/file-corrections.js";
import { FileFreezeStore } from "../../src/service/file-freezes.js";
import {
  claimRequests,
  dropRequest,
  type NewOperatorRequest,
  type OperatorRequest,
  refusedRequests,
  unreadableRequests,
  waitingRequests,
} from "../../src/service/requests.js";
import { CrashFiles } from "../helpers/crash-files.js";
import { smallMethodology } from "../helpers/small-feed.js";

const PARTS = "example.com/parts";
const by = { feedId: "small", reason: "late data", author: "ops" };
const REQUESTS: NewOperatorRequest[] = [
  { ...by, kind: "correct", asOf: "2026-12-02T00:00:00Z", series: [PARTS] },
  { ...by, kind: "freeze", targetKind: "series", target: PARTS },
  { ...by, kind: "unfreeze", targetKind: "series", target: PARTS },
  { ...by, kind: "freeze", targetKind: "series", target: "example.com/none" },
];

const clock = new ManualClock("2026-12-03T00:00:00Z");
const now = () => clock.now();
function targets(files: CrashFiles) {
  return {
    methodology: smallMethodology(),
    corrections: new FileCorrectionQueue("/s/corrections.json", smallMethodology(), now, files),
    freezes: new FileFreezeStore("/s/freezes.json", now, files),
  };
}

async function filed(files: CrashFiles): Promise<void> {
  for (const [n, request] of REQUESTS.entries())
    await dropRequest("/s", request, new Date(now().getTime() + n * 1000), files);
}

async function outcome(files: CrashFiles) {
  const { freezes } = targets(files);
  return {
    waiting: waitingRequests("/s", files),
    corrections: readCorrections("/s/corrections.json", files).map((r) => [r.asOf, r.status]),
    freezes: (await freezes.history("small")).map((r) => [r.target, r.version, r.frozen]),
    refused: refusedRequests("/s", files).map((r) => r.error.includes("example.com/none")),
  };
}

const EXPECTED = {
  waiting: [],
  corrections: [["2026-12-02T00:00:00Z", "pending"]],
  freezes: [
    [PARTS, 1, true],
    [PARTS, 2, false],
  ],
  refused: [true],
};

describe("claimRequests", () => {
  it("records each request in order and removes its file", async () => {
    const files = new CrashFiles();
    await filed(files);
    expect(waitingRequests("/s", files).map((r) => r.kind)).toEqual(REQUESTS.map((r) => r.kind));
    const { taken, refused } = await claimRequests("/s", targets(files), files);
    expect(taken.map((t) => t.kind)).toEqual(["correct", "freeze", "unfreeze"]);
    expect(refused).toHaveLength(1);
    expect(await outcome(files)).toEqual(EXPECTED);
  });

  it("keeps the order of requests filed in the same second", async () => {
    // Every pair would come out in order by chance once in a thousand million runs.
    for (let n = 0; n < 30; n++) {
      const files = new CrashFiles();
      const at = (ms: number) => new Date(now().getTime() + ms);
      const target = { targetKind: "series", target: PARTS } as const;
      await dropRequest("/s", { ...by, kind: "unfreeze", ...target }, at(100), files);
      await dropRequest("/s", { ...by, kind: "freeze", ...target }, at(400), files);
      expect(waitingRequests("/s", files).map((r) => r.kind)).toEqual(["unfreeze", "freeze"]);
      const t = targets(files);
      await t.freezes.record({
        kind: "series",
        target: PARTS,
        feedId: "small",
        frozen: true,
        reason: "the first reason",
        changedBy: "ops",
        expectedVersion: 0,
      });
      await claimRequests("/s", t, files);
      expect((await t.freezes.load("small")).map((r) => [r.frozen, r.reason])).toEqual([
        [true, "late data"],
      ]);
    }
  });

  it("records nothing twice when the process stops at any file operation", async () => {
    const start = new CrashFiles();
    await filed(start);
    const whole = start.restart("killed");
    await claimRequests("/s", targets(whole), whole);
    expect(whole.operations).toBeGreaterThanOrEqual(20);
    for (const kind of ["killed", "power_cut"] as const)
      for (let after = 0; after < whole.operations; after++) {
        const at = `${kind} after ${after}`;
        const stopped = new CrashFiles(start.files, after);
        await expect(claimRequests("/s", targets(stopped), stopped), at).rejects.toThrow();
        const files = stopped.restart(kind);
        await claimRequests("/s", targets(files), files);
        expect(await outcome(files), at).toEqual(EXPECTED);
      }
  });

  it("refuses a file a person wrote that is not a request", async () => {
    const files = new CrashFiles();
    files.set("/s/requests/a.json", "{");
    files.set("/s/requests/b.json", '{"kind":"correct","feed_id":"small"}');
    files.set("/s/requests/c.json.tmp", "{");
    const { refused } = await claimRequests("/s", targets(files), files);
    expect(refused.map((r) => r.error)).toEqual([
      expect.stringContaining("is not JSON"),
      "the request has no reason",
    ]);
  });

  it("goes on after a file it cannot read, and takes it up once it can", async () => {
    const files = new CrashFiles();
    await filed(files);
    const [first] = waitingRequests("/s", files) as [OperatorRequest];
    const read = files.read.bind(files);
    files.read = (file) => {
      if (file.endsWith(`${first.id}.json`))
        throw Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
          syscall: "open",
        });
      return read(file);
    };
    const claimed = await claimRequests("/s", targets(files), files);
    expect(claimed.unreadable).toEqual([{ id: first.id, errno: "EACCES" }]);
    expect(claimed.taken.map((t) => t.kind)).toEqual(["freeze", "unfreeze"]);
    expect(unreadableRequests("/s", files)).toEqual([
      { id: first.id, error: "EACCES: permission denied" },
    ]);
    files.read = read;
    expect(unreadableRequests("/s", files)).toEqual([]);
    const later = await claimRequests("/s", targets(files), files);
    expect(later).toMatchObject({ taken: [{ id: first.id }], unreadable: [] });
  });

  it("stops where it cannot write, and keeps the request", async () => {
    const files = new CrashFiles();
    await filed(files);
    const full = Object.assign(new Error("ENOSPC"), { syscall: "write" });
    const create = files.create.bind(files);
    files.create = async () => {
      throw full;
    };
    await expect(claimRequests("/s", targets(files), files)).rejects.toBe(full);
    files.create = create;
    expect(waitingRequests("/s", files)).toHaveLength(REQUESTS.length);
  });

  it("lists a refused file it cannot read, with why, and the others", () => {
    const files = new CrashFiles();
    files.set("/s/requests/refused/a.json", "x");
    files.set("/s/requests/refused/b.json", '{"kind":"freeze","error":"why"}');
    expect(refusedRequests("/s", files)).toEqual([
      { id: "a", error: expect.stringContaining("a.json is not JSON") },
      { id: "b", kind: "freeze", error: "why" },
    ]);
  });

  it("refuses a request for another feed", async () => {
    const files = new CrashFiles();
    await dropRequest(
      "/s",
      { ...REQUESTS[0], feedId: "other" } as NewOperatorRequest,
      now(),
      files,
    );
    const { refused } = await claimRequests("/s", targets(files), files);
    expect(refused[0]?.error).toBe("the service publishes small, not other");
  });
});

describe("FileCorrectionQueue", () => {
  it("gives no request an id that a host already gave another", async () => {
    const { corrections } = targets(new CrashFiles());
    const request = { feedId: "small", series: [PARTS], reason: "r", requestedBy: "ops" };
    await corrections.request({ ...request, asOf: "2026-12-02T00:00:00Z" }, "correction-2");
    const next = await corrections.request({ ...request, asOf: "2026-12-03T00:00:00Z" });
    expect(next.id).toBe("correction-3");
    await corrections.cancel(next.id, "ops");
    expect((await corrections.list()).map((r) => [r.asOf, r.status])).toEqual([
      ["2026-12-02T00:00:00Z", "pending"],
      ["2026-12-03T00:00:00Z", "cancelled"],
    ]);
  });

  it("keeps the revision a correction runs as across a restart, before it is used", async () => {
    const files = new CrashFiles();
    const request = { feedId: "small", asOf: "2026-12-02T00:00:00Z", series: [PARTS], reason: "r" };
    const queue = targets(files).corrections;
    const { id } = await queue.request({ ...request, requestedBy: "ops" }, "one");
    expect(id).toBe("one");
    // Filed twice, it is one request; another for the date is refused while it is open.
    expect(await queue.request({ ...request, requestedBy: "ops" }, "one")).toMatchObject({ id });
    await expect(queue.request({ ...request, requestedBy: "ops" }, "two")).rejects.toThrow();
    await queue.claim();
    await queue.assign(id, 2);
    expect(await targets(files).corrections.running()).toEqual([
      expect.objectContaining({ id, revision: 2 }),
    ]);
  });

  it("names a file of another format", () => {
    const files = new CrashFiles();
    files.set("/s/corrections.json", '{"format":2}');
    expect(() => readCorrections("/s/corrections.json", files)).toThrow(
      "/s/corrections.json has format 2; this version reads 1",
    );
  });

  it.each(['{"format":1}', '{"format":1,"requests":null}', '{"format":1,"records":null}'])(
    "refuses a damaged file instead of taking it for an empty one: %s",
    (text) => {
      const files = new CrashFiles();
      // No file is an empty list. A freeze that was recorded must not be lifted in silence.
      expect(readCorrections("/s/corrections.json", files)).toEqual([]);
      files.set("/s/corrections.json", text);
      files.set("/s/freezes.json", text);
      expect(() => readCorrections("/s/corrections.json", files)).toThrow(
        "/s/corrections.json has no list of requests; restore it from a backup",
      );
      expect(() => new FileFreezeStore("/s/freezes.json", undefined, files)).toThrow(
        "/s/freezes.json has no list of records; restore it from a backup",
      );
    },
  );
});
