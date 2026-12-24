import { describe, expect, it } from "vitest";
import { attachErrorContext, PublisherError, SnapshotWarning } from "../../src/publisher/errors.js";
import { SourceNotReadyError } from "../../src/publisher/index.js";
import { errorLogFields, logAlertSink } from "../../src/runtime/index.js";

const SECRET = "contributor co-7 holds 9999";
const AT = { code: "source_failed", step: "compute", source: "example.issuers", series: "a/b" };

/** A source's error as the publisher rethrows it: named, with a cause. */
function sourceError(): Error {
  const error = new TypeError(SECRET, { cause: new Error("socket reset for co-8") });
  attachErrorContext(error, {
    code: "source_failed",
    step: "compute",
    source: "example.issuers",
    series: "a/b",
  });
  return error;
}

function recorder() {
  const lines: { level: string; message: string; data?: Record<string, unknown> }[] = [];
  const at = (level: string) => (message: string, data?: Record<string, unknown>) => {
    lines.push({ level, message, ...(data ? { data } : {}) });
  };
  return { lines, log: { info: at("info"), warn: at("warn"), error: at("error") } };
}

describe("logAlertSink", () => {
  it("says what failed and where, never the message", () => {
    const { lines, log } = recorder();
    const sink = logAlertSink(log);
    sink.failed("snapshot 2026-06-05T00:00:00Z", sourceError());
    sink.waiting("2026-06-05T00:00:00Z", SECRET, sourceError());
    expect(lines).toEqual([
      {
        level: "error",
        message: "cadf snapshot 2026-06-05T00:00:00Z failed",
        data: { what: "snapshot 2026-06-05T00:00:00Z", error: "TypeError", ...AT },
      },
      {
        level: "info",
        message: "cadf inputs not ready",
        data: {
          asOf: "2026-06-05T00:00:00Z",
          code: "source_failed",
          source: "example.issuers",
          series: "a/b",
        },
      },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/co-\d|9999/);
  });

  it("adds messages, causes and waiting reasons only when errorDetail asks", () => {
    const { lines, log } = recorder();
    const sink = logAlertSink(log, { errorDetail: true });
    sink.failed("snapshot 2026-06-05T00:00:00Z", sourceError());
    sink.waiting("2026-06-05T00:00:00Z", SECRET);
    expect(lines[0]?.data).toEqual({
      what: "snapshot 2026-06-05T00:00:00Z",
      error: "TypeError",
      ...AT,
      errorMessage: SECRET,
      causes: ["Error: socket reset for co-8"],
    });
    expect(lines[1]?.data).toEqual({ asOf: "2026-06-05T00:00:00Z", reason: SECRET });
  });

  it("warns of a snapshot that needs attention", () => {
    const { lines, log } = recorder();
    logAlertSink(log).warning?.(
      "snapshot 2026-06-05T00:00:00Z",
      new SnapshotWarning("released_after_record", "released at ..."),
    );
    expect(lines).toEqual([
      {
        level: "warn",
        message: "cadf snapshot 2026-06-05T00:00:00Z needs attention",
        data: {
          what: "snapshot 2026-06-05T00:00:00Z",
          error: "SnapshotWarning",
          code: "released_after_record",
        },
      },
    ]);
  });
});

describe("errorLogFields", () => {
  it("reads a package error's own code, and only a code the package defines", () => {
    expect(errorLogFields(new PublisherError("x", { code: "step_conflict" }))).toEqual({
      error: "PublisherError",
      code: "step_conflict",
    });
    // A database driver's code can be anything, so it is not logged as ours.
    expect(errorLogFields(Object.assign(new Error("x"), { code: "co-1" }))).toEqual({
      error: "Error",
    });
    expect(errorLogFields(SECRET)).toEqual({ error: "string" });
    expect(errorLogFields(undefined)).toEqual({ error: "undefined" });
  });

  it("follows a chain of causes, ends a loop, and opens an empty AggregateError", () => {
    const loop = new Error("a");
    loop.cause = loop;
    const { causes } = errorLogFields(loop, { errorDetail: true });
    expect(causes?.length).toBeLessThan(10);
    const refused = new AggregateError([new Error("::1 refused"), new Error("127.0.0.1 refused")]);
    const failed = new Error("fetch failed", { cause: refused });
    expect(errorLogFields(failed, { errorDetail: true }).causes).toEqual([
      "AggregateError: ::1 refused, 127.0.0.1 refused",
    ]);
    expect(errorLogFields("plain", { errorDetail: true })).toEqual({
      error: "string",
      errorMessage: "plain",
    });
  });

  it("does not take a waiting source for a failure", () => {
    expect(errorLogFields(new SourceNotReadyError("later"))).toEqual({
      error: "SourceNotReadyError",
    });
  });
});
