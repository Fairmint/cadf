/** `cadf` itself: choosing the command, help, the version, and how it is started and piped. */
import { EventEmitter } from "node:events";
import {
  closeSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { EXPORT_OPTIONS } from "../../src/cli/export.js";
import { exitWith, isStarted, streamOutput } from "../../src/cli/process.js";
import { VALIDATE_OPTIONS } from "../../src/cli/validate.js";
import { LEDGER_ENV, PARTY_KEY_ENV } from "../../src/cli-env.js";
import { SERVICE_ENV } from "../../src/service/config.js";
import { cadf } from "./run.js";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, fsyncSync: vi.fn(real.fsyncSync) };
});

const COMMANDS = [
  "validate",
  "export",
  "check",
  "serve",
  "correct",
  "freeze",
  "unfreeze",
  "requests",
];

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

describe("cadf", () => {
  it("prints package.json's version for --version and -V", async () => {
    const { version } = JSON.parse(readFileSync(root("package.json"), "utf8"));
    for (const flag of ["--version", "-V"])
      expect(await cadf([flag])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
  });

  it("lists the commands for --help, -h and help", async () => {
    for (const argv of [["--help"], ["-h"], ["help"]]) {
      const { code, stdout } = await cadf(argv);
      expect(code).toBe(0);
      expect(stdout).toMatch(/^usage: cadf <command>/);
      for (const name of COMMANDS) expect(stdout).toMatch(new RegExp(`^  ${name} `, "m"));
    }
  });

  it("prints one command's help for help <command> and <command> --help", async () => {
    for (const name of COMMANDS) {
      const help = await cadf(["help", name]);
      expect(help.code).toBe(0);
      expect(help.stdout).toMatch(new RegExp(`^usage: cadf ${name}`));
      expect(help.stdout).toMatch(/Exit codes:/);
      expect(await cadf([name, "--help"])).toEqual(help);
      expect(await cadf(["--help", name])).toEqual(help);
    }
  });

  it("lists every variable of the service in the help of serve", async () => {
    const { stdout } = await cadf(["serve", "--help"]);
    for (const name of [...Object.values(SERVICE_ENV), LEDGER_ENV.url])
      expect(stdout).toMatch(new RegExp(`^  ${name} +\\S`, "m"));
  });

  it.each([
    ["an unknown command", ["frob"], /^unknown command frob: one of .*\nrun cadf --help\n$/],
    ["help for one", ["help", "frob"], /^unknown command frob: one of .*\nrun cadf --help\n$/],
    ["options and no command", ["--json", "https://x.example"], /^name a command: one of /],
    ["nothing", [], /^usage: cadf <command>/],
  ])("exits 2 for %s", async (_, argv, message) => {
    const { code, stdout, stderr } = await cadf(argv);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(message);
  });

  it("takes a command's options before its name, as it always did", async () => {
    const { code, stderr } = await cadf(["--json", "validate", "x.example"]);
    expect(code).toBe(2);
    expect(stderr).toMatch(/did you mean https:\/\/x.example/);
  });
});

describe("docs/cli.md and --help", () => {
  const docs = readFileSync(root("docs/cli.md"), "utf8");
  const section = (name: string) => docs.split(/^## /m).find((s) => s.startsWith(`cadf ${name}`));

  it.each([
    ["validate", VALIDATE_OPTIONS],
    ["export", EXPORT_OPTIONS],
  ])("list every option of %s", async (name, options) => {
    const { stdout } = await cadf([name, "--help"]);
    for (const option of Object.keys(options)) {
      expect(stdout, option).toMatch(new RegExp(`^  --${option}\\b`, "m"));
      expect(section(name), option).toMatch(new RegExp(`^\\| \`--${option}[ \`]`, "m"));
    }
    // And none that is not one.
    const known = new Set([...Object.keys(options), "help"]);
    for (const [, option = ""] of `${section(name)}`.matchAll(/^\| `--([a-z-]+)/gm))
      expect(known, option).toContain(option);
  });

  it("documents every ledger variable", () => {
    for (const name of Object.values({ ...LEDGER_ENV, ...PARTY_KEY_ENV }))
      expect(docs).toContain(`\`${name}\``);
  });
});

describe("isStarted", () => {
  it("knows its own path, a link to it under any name, and no other script", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadf-bin-"));
    const script = join(dir, "cli.js");
    writeFileSync(script, "");
    writeFileSync(join(dir, "other.js"), "");
    const link = join(dir, "cadf-0.15");
    symlinkSync(script, link);
    const url = pathToFileURL(script).href;
    expect(isStarted(url, script)).toBe(true);
    expect(isStarted(url, link)).toBe(true);
    expect(isStarted(pathToFileURL(link).href, script)).toBe(true);
    expect(isStarted(url, join(dir, "cli"))).toBe(true);
    // Another program that imports this module, whatever its name.
    expect(isStarted(url, join(dir, "other.js"))).toBe(false);
    expect(isStarted(url, join(dir, "gone", "cli.js"))).toBe(false);
    expect(isStarted(url, undefined)).toBe(false);
  });
});

describe("exitWith", () => {
  function started(command: Promise<number>) {
    const codes: number[] = [];
    let errors = "";
    const proc = Object.assign(new EventEmitter(), {
      exit: (code: number) => void codes.push(code),
      stderr: { write: (text: string) => (errors += text) },
    });
    exitWith(command, proc as unknown as Parameters<typeof exitWith>[1]);
    return { proc, codes, errors: () => errors };
  }

  it("ends with the command's code, or 2 when it fails", async () => {
    const done = started(Promise.resolve(1));
    const failed = started(Promise.reject(new Error("lost")));
    await new Promise(setImmediate);
    expect([done.codes, done.errors()]).toEqual([[1], ""]);
    expect(failed.codes).toEqual([2]);
    expect(failed.errors()).toMatch(/^cadf: Error: lost\n/);
  });

  it("ends with 2 when nothing is left to run and the command still waits", () => {
    // What a sources module does whose factory or `close` never settles.
    const { proc, codes, errors } = started(new Promise(() => {}));
    expect(codes).toEqual([]);
    proc.emit("beforeExit", 0);
    expect(codes).toEqual([2]);
    expect(errors()).toMatch(/^cadf: the command did not finish/);
  });
});

describe("streamOutput", () => {
  const stream = (error: Error | null) =>
    new Writable({ write: (_chunk, _encoding, done) => setImmediate(done, error) });

  it("waits for what was written", async () => {
    const chunks: string[] = [];
    const slow = new Writable({
      write(chunk, _, done) {
        setImmediate(() => {
          chunks.push(String(chunk));
          done();
        });
      },
    });
    const out = streamOutput(slow, stream(null));
    out.stdout("a");
    out.stdout("b");
    await out.flush?.();
    expect(chunks).toEqual(["a", "b"]);
  });

  it("gives the error of a write to flush, and writes nothing after it", async () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const out = streamOutput(stream(epipe), stream(null));
    out.stdout("a");
    await expect(out.flush?.()).rejects.toBe(epipe);
    out.stdout("b");
    await expect(out.flush?.()).rejects.toBe(epipe);
  });

  it("names a full disk, also when the stream throws at once, as a redirected file's does", async () => {
    const full = new Writable({
      write() {
        throw new Error("ENOSPC: no space left on device");
      },
    });
    const out = streamOutput(full, stream(null));
    out.stdout("a");
    await expect(out.flush?.()).rejects.toThrow(/^standard output could not be written: ENOSPC/);
  });
});

describe("streamOutput to a file", () => {
  /** What `process.stdout` is when it is redirected: a stream with the file's descriptor. */
  function redirected() {
    const file = join(mkdtempSync(join(tmpdir(), "cadf-stdout-")), "rows.jsonl");
    const fd = openSync(file, "a");
    const stdout = new Writable({
      write(chunk, _encoding, done) {
        writeSync(fd, chunk);
        done();
      },
    });
    const stderr = new Writable({ write: (_chunk, _encoding, done) => done() });
    return { file, fd, out: streamOutput(Object.assign(stdout, { fd }), stderr) };
  }

  it("has the rows on the disk after flush, so that a state saved next never claims lost ones", async () => {
    const { file, fd, out } = redirected();
    vi.mocked(fsyncSync).mockClear();
    let onDisk = "";
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      onDisk = readFileSync(file, "utf8");
    });
    out.stdout("a\n");
    await out.flush?.();
    expect(vi.mocked(fsyncSync).mock.calls).toEqual([[fd]]);
    expect(onDisk).toBe("a\n");
    closeSync(fd);
  });

  it("fails flush, also a later one, when the file cannot be synced", async () => {
    const { fd, out } = redirected();
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw new Error("EIO: i/o error, fsync");
    });
    out.stdout("a\n");
    for (let i = 0; i < 2; i++)
      await expect(out.flush?.()).rejects.toThrow(/^standard output could not be written: EIO/);
    closeSync(fd);
  });

  it("does not sync a log", async () => {
    const { fd, out } = redirected();
    vi.mocked(fsyncSync).mockClear();
    out.log?.("a\n");
    await out.flush?.();
    expect(fsyncSync).not.toHaveBeenCalled();
    closeSync(fd);
  });
});

describe("the log of streamOutput", () => {
  /** Fails with `error` while it is set, by the callback or by throwing, as a redirected file can. */
  function log(throws = false) {
    const state = { error: null as Error | null, text: "", errors: "" };
    const write = (add: (text: string) => void) => (text: string, done: (e?: Error) => void) => {
      const { error } = state;
      if (error && throws) throw error;
      if (!error) add(text);
      queueMicrotask(() => done(error ?? undefined));
      return true;
    };
    const stream = (add: (text: string) => void) =>
      Object.assign(new EventEmitter(), { write: write(add) }) as unknown as Writable;
    const out = streamOutput(
      stream((text) => {
        state.text += text;
      }),
      Object.assign(new EventEmitter(), {
        write: (text: string, done: () => void) => {
          state.errors += text;
          done();
        },
      }) as unknown as Writable,
    );
    return { state, out, line: (text: string) => out.log?.(`${text}\n`) };
  }
  const full = () => Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });

  it.each([false, true])("goes on after a full disk (throws: %s), and says so once", async (t) => {
    const { state, out, line } = log(t);
    line("1");
    state.error = full();
    line("2");
    line("3");
    await out.flush?.();
    expect(state.errors).toBe(
      "a log line could not be written, and is lost: ENOSPC: no space left\n",
    );
    state.error = null;
    line("4");
    line("5");
    // The line break ends what part of a lost line the disk still took.
    expect(state.text).toBe("1\n\n4\n5\n");
    await out.flush?.();
    state.error = full();
    line("6");
    await out.flush?.();
    expect(state.errors.match(/ENOSPC/g)).toHaveLength(2);
  });

  it("writes nothing more to a closed pipe", async () => {
    const { state, out, line } = log();
    state.error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    line("1");
    await out.flush?.();
    state.error = null;
    line("2");
    await out.flush?.();
    expect(state).toMatchObject({ text: "", errors: expect.stringMatching(/EPIPE/) });
  });

  it("does not fail when stderr is the same full disk", async () => {
    const error = full();
    const throwing = () =>
      Object.assign(new EventEmitter(), {
        write() {
          throw error;
        },
      }) as unknown as Writable;
    const out = streamOutput(throwing(), throwing());
    out.log?.("1\n");
    out.stderr("2\n");
    await out.flush?.();
  });
});
