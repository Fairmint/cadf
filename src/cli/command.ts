/** What every `cadf` command is made of, so that each one lives in its own module. */
import type { Env } from "../cli-env.js";

/** Where a command writes: data on stdout, everything about the run on stderr. */
export interface CliOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface Command {
  name: string;
  /** One line for `cadf --help`. */
  summary: string;
  /** The full text of `cadf <name> --help`: usage, one line per option, exit codes, examples. */
  help: string;
  /** Runs with the arguments after the command's name and returns the exit code. */
  run(argv: readonly string[], env: Env, out: CliOutput): Promise<number>;
}
