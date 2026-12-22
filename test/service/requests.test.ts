/** Operator requests and the files they are kept in, across a stop at any point. */
import { describe, expect, it } from "vitest";
import { ManualClock } from "../../src/publisher/index.js";
import { FileCorrectionQueue, readCorrections } from "../../src/service/file-corrections.js";
import { FileFreezeStore } from "../../src/service/file-freezes.js";
import {
  claimRequests,
  dropRequest,
  type NewOperatorRequest,
  refusedRequests,
  waitingRequests,
} from "../../src/service/requests.js";
import { CrashFiles } from "../helpers/crash-files.js";
import { smallMethodology } from "../helpers/small-feed.js";

const PARTS = "example.com/parts";
const by = { feedId: "small", reason: "late data", author: "ops" };
const REQUESTS: NewOperatorRequest[] = [
  { ...by, kind: "correct", date: "2026-12-01", series: [PARTS] },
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
    corrections: readCorrections("/s/corrections.json", files).map((r) => [r.date, r.status]),
    freezes: (await freezes.history("small")).map((r) => [r.target, r.version, r.frozen]),
    refused: refusedRequests("/s", files).map((r) => r.error.includes("example.com/none")),
  };
}

const EXPECTED = {
  waiting: [],
  corrections: [["2026-12-01", "pending"]],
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

  it("refuses a file a person wrote that is not a request, and leaves one it cannot read", async () => {
    const files = new CrashFiles();
    files.set("/s/requests/a.json", "{");
    files.set("/s/requests/b.json", '{"kind":"correct","feed_id":"small"}');
    files.set("/s/requests/c.json.tmp", "{");
    const { refused } = await claimRequests("/s", targets(files), files);
    expect(refused.map((r) => r.error)).toEqual([
      expect.stringContaining("is not JSON"),
      "the request has no reason",
    ]);
    const failing = Object.assign(new Error("EACCES"), { syscall: "open" });
    await dropRequest("/s", REQUESTS[0] as NewOperatorRequest, now(), files);
    const { read } = files;
    files.read = () => {
      throw failing;
    };
    const t = targets(new CrashFiles());
    await expect(claimRequests("/s", t, files)).rejects.toBe(failing);
    files.read = read;
    expect(waitingRequests("/s", files)).toHaveLength(1);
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
  it("keeps the revision a correction runs as across a restart, before it is used", async () => {
    const files = new CrashFiles();
    const request = { feedId: "small", date: "2026-12-01", series: [PARTS], reason: "r" };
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
});
