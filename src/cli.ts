#!/usr/bin/env node
import { checkCommand } from "./cli/check.js";
import { type CliOutput, type Command, OutputError, UsageError } from "./cli/command.js";
import { exportCommand } from "./cli/export.js";
import { operatorCommands } from "./cli/operator.js";
import { DOCS_URL } from "./cli/options.js";
import { BROKEN_PIPE_EXIT, isBrokenPipe, isStarted, streamOutput } from "./cli/process.js";
import { serveCommand } from "./cli/serve.js";
import { validateCommand } from "./cli/validate.js";
import { installedVersion } from "./cli/version.js";
/**
 * `cadf`: picks the command its first argument names and runs it. Each command
 * is a module of src/cli/; docs/cli.md is the reference.
 */
import type { Env } from "./cli-env.js";

/** Every command, in the order `cadf --help` lists them. */
const COMMANDS: readonly Command[] = [
  validateCommand,
  exportCommand,
  checkCommand,
  serveCommand,
  ...operatorCommands,
];

function overview(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length)) + 2;
  return `usage: cadf <command> [options]

Commands:
${COMMANDS.map((c) => `  ${c.name.padEnd(width)}${c.summary}`).join("\n")}

  cadf help <command>   a command's options, exit codes and examples
  cadf --version        the installed version

Reference: ${DOCS_URL}/cli.md
`;
}

function commandNamed(name: string | undefined): Command | undefined {
  return COMMANDS.find((c) => c.name === name);
}

/** The command and its arguments. The options may come first: `cadf --json validate <base-url>`. */
function selectCommand(argv: readonly string[]): { command: Command; args: readonly string[] } {
  const [first = ""] = argv;
  const at = first.startsWith("-") ? argv.findIndex((a) => commandNamed(a) !== undefined) : 0;
  const command = commandNamed(argv[at]);
  if (!command) {
    const what = first.startsWith("-") ? "name a command" : `unknown command ${first}`;
    throw new UsageError(`${what}: one of ${COMMANDS.map((c) => c.name).join(", ")}`);
  }
  return { command, args: argv.filter((_, i) => i !== at) };
}

const isHelp = (arg: string | undefined): boolean => arg === "--help" || arg === "-h";

async function dispatch(argv: readonly string[], env: Env, out: CliOutput): Promise<number> {
  const [first, second] = argv;
  if (first === undefined) {
    out.stderr(overview());
    return 2;
  }
  if (first === "--version" || first === "-V") {
    out.stdout(`${installedVersion()}\n`);
    return 0;
  }
  const asked = first === "help" || isHelp(first);
  if (asked && second === undefined) {
    out.stdout(overview());
    return 0;
  }
  const { command, args } = selectCommand(first === "help" ? argv.slice(1) : argv);
  if (asked || args.some(isHelp)) {
    out.stdout(`${command.help}\n`);
    return 0;
  }
  try {
    return await command.run(args, env, out);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    out.stderr(`${e.message}\nrun cadf ${command.name} --help\n`);
    return 2;
  }
}

/** Runs `cadf` with `argv` (without the node and script paths) and returns the exit code. */
export async function main(
  argv: readonly string[],
  env: Env = process.env,
  out: CliOutput = streamOutput(process.stdout, process.stderr),
): Promise<number> {
  try {
    const code = await dispatch(argv, env, out);
    await out.flush?.();
    return code;
  } catch (e) {
    // Whoever read the output has all it wanted: nothing to report.
    if (isBrokenPipe(e)) return BROKEN_PIPE_EXIT;
    if (e instanceof OutputError) out.stderr(`${e.message}\n`);
    else if (e instanceof UsageError) out.stderr(`${e.message}\nrun cadf --help\n`);
    else throw e;
    return 2;
  }
}

if (isStarted(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`cadf: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      process.exit(2);
    },
  );
}
