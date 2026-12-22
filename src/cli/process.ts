/** What `cadf` needs of the process it runs in: its output streams, and whether it was started. */
import { realpathSync } from "node:fs";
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

/**
 * `CliOutput` over two streams. A failed write to stdout is kept and thrown
 * by `flush`, not raised as an uncaught stream error: a closed pipe as it is,
 * anything else (a full disk) as an `OutputError`.
 */
export function streamOutput(stdout: Writable, stderr: Writable): CliOutput {
  let failure: Error | null = null;
  let written: Promise<void> = Promise.resolve();
  let reported: Promise<void> = Promise.resolve();
  stdout.on("error", (e: Error) => {
    failure ??= e;
  });
  // With no stderr there is nowhere to say so.
  stderr.on("error", () => {});
  return {
    stdout(text) {
      if (failure) return;
      written = new Promise((done) => {
        const end = (e?: Error | null) => {
          if (e) failure ??= e;
          done();
        };
        try {
          stdout.write(text, end);
        } catch (e) {
          // Node.js writes to a redirected file at once, and throws from here.
          end(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
    stderr(text) {
      reported = new Promise((done) => {
        stderr.write(text, () => done());
      });
    },
    async flush() {
      await written;
      await reported;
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
