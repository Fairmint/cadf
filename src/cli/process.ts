/** What `cadf` needs of the process it runs in: its output streams, and whether it was started. */
import { fstatSync, fsyncSync, realpathSync } from "node:fs";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { errorText } from "../internal/util.js";
import { type CliOutput, OutputError } from "./command.js";

/** What a process stopped by `SIGPIPE` exits with, which is what a closed pipe means elsewhere. */
export const BROKEN_PIPE_EXIT = 141;

/** True for the error of writing to a pipe whose reader is gone (`cadf export ... | head`). */
export function isBrokenPipe(e: unknown): boolean {
  return e instanceof Error && "code" in e && e.code === "EPIPE";
}

/** Writes `text`, and gives its error to `end`. */
function writeTo(stream: Writable, text: string, end: (e: Error | null) => void): void {
  try {
    stream.write(text, (e) => end(e ?? null));
  } catch (e) {
    // Node.js writes to a redirected file at once, and can throw from here.
    end(e instanceof Error ? e : new Error(String(e)));
  }
}

/**
 * Writes log lines to `stream`. A disk that was full for a moment must not
 * silence a service until its next start, so each line is tried, except on a
 * pipe whose reader is gone. `report` hears of the first line that is lost.
 */
function logTo(stream: Writable, report: (text: string) => void): (line: string) => Promise<void> {
  let state: "ok" | "failing" | "closed" = "ok";
  let cut = false;
  return (line) =>
    new Promise((done) => {
      if (state === "closed") return done();
      // A disk that fills up takes part of a line: end it, so that this one can be read.
      const text = cut ? `\n${line}` : line;
      cut = false;
      writeTo(stream, text, (e) => {
        if (e && state === "ok")
          report(`a log line could not be written, and is lost: ${errorText(e)}\n`);
        if (!e) state = "ok";
        else {
          state = isBrokenPipe(e) ? "closed" : "failing";
          cut = true;
        }
        done();
      });
    });
}

/** Waits until the file `stream` is redirected to is on the disk. A pipe or a terminal has none. */
function syncFile(stream: Writable & { readonly fd?: unknown }): void {
  if (typeof stream.fd === "number" && fstatSync(stream.fd).isFile()) fsyncSync(stream.fd);
}

/**
 * `CliOutput` over two streams. A failed write of data to stdout is kept and
 * thrown by `flush`, not raised as an uncaught stream error: a closed pipe as
 * it is, anything else (a full disk) as an `OutputError`. No data is written
 * after it, since what follows a gap would look complete.
 */
export function streamOutput(stdout: Writable, stderr: Writable): CliOutput {
  let failure: Error | null = null;
  let written: Promise<void> = Promise.resolve();
  let reported: Promise<void> = Promise.resolve();
  let logs = false;
  stdout.on("error", (e: Error) => {
    if (!logs) failure ??= e;
  });
  // With no stderr there is nowhere to say so.
  stderr.on("error", () => {});
  const report = (text: string) => {
    reported = new Promise((done) => writeTo(stderr, text, () => done()));
  };
  const writeLog = logTo(stdout, report);
  return {
    stdout(text) {
      if (failure) return;
      written = new Promise((done) => {
        writeTo(stdout, text, (e) => {
          if (e) failure ??= e;
          done();
        });
      });
    },
    stderr: report,
    log(text) {
      logs = true;
      written = writeLog(text);
    },
    async flush() {
      await written;
      await reported;
      try {
        if (!failure && !logs) syncFile(stdout);
      } catch (e) {
        failure = e instanceof Error ? e : new Error(String(e));
      }
      if (failure)
        throw isBrokenPipe(failure)
          ? failure
          : new OutputError(`standard output could not be written: ${errorText(failure)}`);
    },
  };
}

/** The file `path` names, through symlinks; null when there is none. */
function realFile(path: string): string | null {
  try {
    const file = realpathSync.native(path);
    // Windows paths name one file in any letter case.
    return process.platform === "win32" ? file.toLowerCase() : file;
  } catch {
    return null;
  }
}

/**
 * True when Node.js was started with the module at `moduleUrl`: under its own
 * path, or through a link to it such as `node_modules/.bin/cadf` or a global
 * bin directory's.
 */
export function isStarted(moduleUrl: string, script = process.argv[1]): boolean {
  if (script === undefined) return false;
  const module = realFile(fileURLToPath(moduleUrl));
  // `node dist/cli` leaves the extension out.
  return module !== null && (realFile(script) === module || realFile(`${script}.js`) === module);
}

/**
 * Ends the process with the exit code of `command`; 2 when it fails. Node.js
 * ends with 0 when nothing is left to run, although `command` still waits: a
 * sources module whose promise never settles must not pass for a success.
 */
export function exitWith(
  command: Promise<number>,
  proc: Pick<NodeJS.Process, "exit" | "once" | "stderr"> = process,
): void {
  const fail = (text: string) => {
    proc.stderr.write(`cadf: ${text}\n`);
    proc.exit(2);
  };
  proc.once("beforeExit", () =>
    fail("the command did not finish: it waits for a promise that never settles"),
  );
  command.then(
    (code) => proc.exit(code),
    (e: unknown) => fail(e instanceof Error ? (e.stack ?? e.message) : String(e)),
  );
}
