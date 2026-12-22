/** What every `cadf` command is made of, so that each one lives in its own module. */
import type { Env } from "../cli-env.js";

/** Where a command writes: data on stdout, everything about the run on stderr. */
export interface CliOutput {
  stdout(text: string): void;
  stderr(text: string): void;
  /**
   * Writes to stdout as a log that goes on for as long as the command runs:
   * a line that cannot be written is lost, and the next one is tried again.
   * It never fails `flush`. A command writes data or a log, not both.
   */
  log?(text: string): void;
  /**
   * Waits until everything written so far was handed to the system, or is on
   * the disk when stdout is a file, and rejects when that failed (`EPIPE`: the
   * reader closed the pipe). A command that records what it delivered awaits it
   * first. Absent where a write is done when it returns.
   */
  flush?(): Promise<void>;
}

/**
 * A mistake in how a command was called: an option, an argument, or a file or
 * variable it names. `cadf` prints the message and where the help is, and exits 2.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** What a command was asked to write could not be written: `cadf` prints the message and exits 2. */
export class OutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutputError";
  }
}

export interface Command {
  name: string;
  /** One line for `cadf --help`. */
  summary: string;
  /** The full text of `cadf <name> --help`: usage, one line per option, exit codes, examples. */
  help: string;
  /**
   * Runs with the arguments after the command's name and returns the exit
   * code. It may throw a `UsageError` or an `OutputError`. `--help` never reaches it.
   */
  run(argv: readonly string[], env: Env, out: CliOutput): Promise<number>;
}
