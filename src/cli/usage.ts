/** Argument handling shared by the commands about a publisher: `cadf check` and the operator commands. */
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import type { Env } from "../cli-env.js";
import { errorText } from "../internal/util.js";
import type { CliOutput, Command } from "./command.js";

/** The command was called wrongly, or something it names cannot be read: exit code 2. */
class CallError extends Error {}

export function callError(message: string): Error {
  return new CallError(message);
}

/** `parseArgs`, strict; an empty value (often an unset shell variable) is a mistake too. */
export function parseCall<T extends ParseArgsOptionsConfig>(argv: readonly string[], options: T) {
  let parsed: ReturnType<
    typeof parseArgs<{ args: string[]; allowPositionals: true; strict: true; options: T }>
  >;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options });
  } catch (e) {
    // Node.js goes on about positional arguments; the first sentence names the option.
    throw callError(errorText(e).split(/\n|\. To specify/)[0] ?? "");
  }
  for (const [name, value] of Object.entries(parsed.values))
    for (const one of Array.isArray(value) ? value : [value])
      if (typeof one === "string" && one.trim() === "") throw callError(`--${name} needs a value`);
  return parsed;
}

/** A command whose `callError`s are printed with where the help is, and exit 2. */
export function commandOf(command: Command): Command {
  return {
    ...command,
    async run(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
      try {
        return await command.run(argv, env, out);
      } catch (e) {
        if (!(e instanceof CallError)) throw e;
        out.stderr(`${e.message}\nRun cadf ${command.name} --help for its usage.\n`);
        return 2;
      }
    },
  };
}
