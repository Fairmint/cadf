/**
 * The package against a real Canton ledger (`scripts/test-ledger.ts`): `cadf
 * serve` publishes several days, through a lost reply, a correction and an
 * observer change, and `cadf validate` and `cadf export` confirm the feed on
 * the ledger, as the publisher, as an observer and by disclosure.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import type { CadfItem } from "../../src/core/index.js";
import type { ServiceStatus } from "../../src/service/status.js";
import type { ValidationReport } from "../../src/validate/report.js";
import { cadf } from "../cli/run.js";
import { EXAMPLE } from "../helpers/service.js";
import { freePort, LEDGER_URL, newParty, USER } from "./sandbox.js";

const DAYS = 4;
const day = (ago: number) => new Date(Date.now() - ago * 864e5).toISOString().slice(0, 10);
/** The first of `DAYS` snapshots; the last is today's midnight. */
const START = day(DAYS - 1);

/** The example's sources, with the first snapshot's stock read from `STOCK`. */
const SOURCES = `
import { sources as example } from ${JSON.stringify(join(EXAMPLE, "sources.mjs"))};
export const sources = (env) => ({
  ...example,
  stock: {
    ...example.stock,
    async compute(request) {
      const point = await example.stock.compute(request);
      const first = point.cutoff.startsWith(${JSON.stringify(START)});
      return first && request.dimensions.grade === "standard" ? { ...point, value: env.STOCK } : point;
    },
  },
});
`;

describe.skipIf(!LEDGER_URL)("cadf serve on Canton", { timeout: 120_000 }, () => {
  let dir: string;
  let env: Record<string, string>;
  let parties: { publisher: string; observer: string; other: string };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cadf-live-"));
    parties = {
      publisher: await newParty("publisher"),
      observer: await newParty("observer"),
      other: await newParty("other"),
    };
    writeFileSync(join(dir, "sources.mjs"), SOURCES);
    const port = await freePort();
    env = {
      CADF_METHODOLOGY: join(EXAMPLE, "methodology.json"),
      CADF_PROFILES: join(EXAMPLE, "profile.json"),
      CADF_SOURCES: join(dir, "sources.mjs"),
      CADF_BASE_URL: `http://127.0.0.1:${port}`,
      CADF_HOST: "127.0.0.1",
      CADF_PORT: String(port),
      CADF_NETWORK: "localnet",
      CADF_FEED_START: START,
      CADF_SETTLE_SECONDS: "0",
      CADF_STATE_DIR: join(dir, "state"),
      CADF_PUBLISHER_PARTY: parties.publisher,
      CADF_SIGNING_SEED: "07".repeat(32),
      CADF_LOG_ERROR_DETAIL: "1",
      CADF_LEDGER_JSON_API_URL: LEDGER_URL as string,
      CADF_LEDGER_USER_ID: USER,
      STOCK: "1000",
    };
  });
  afterEach(() => void vi.unstubAllGlobals());
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs `cadf serve` through its first sweep, then `check` while it serves, and stops it. */
  async function serve(check: (sweep: string) => Promise<void>, more: Record<string, string> = {}) {
    const lines: string[] = [];
    const stopped = process.listeners("SIGTERM");
    const code = main(
      ["serve"],
      { ...env, ...more },
      {
        log: (t) => void lines.push(t),
        stdout: (t) => void lines.push(t),
        stderr: (t) => void lines.push(t),
      },
    );
    try {
      const outcome = await vi.waitFor(
        async () => {
          const res = await fetch(`${env.CADF_BASE_URL}/status`);
          const { last_run } = (await res.json()) as ServiceStatus;
          expect(last_run).not.toBeNull();
          return last_run?.result ?? "";
        },
        { timeout: 60_000, interval: 200 },
      );
      await check(outcome);
    } catch (e) {
      throw new Error(`with this log:\n${lines.join("")}`, { cause: e });
    } finally {
      for (const listener of process.listeners("SIGTERM"))
        if (!stopped.includes(listener)) listener("SIGTERM");
      expect(await code).toBe(0);
    }
    return lines;
  }

  /** `cadf validate --ledger` over the whole feed: its exit code, and every check that did not pass. */
  async function validate(args: string[] = [], more: Record<string, string> = {}) {
    const url = env.CADF_BASE_URL as string;
    const profile = env.CADF_PROFILES as string;
    const { code, stdout } = await cadf(
      ["validate", url, "--profile", profile, "--since", "start", "--ledger", "--json", ...args],
      undefined,
      { ...env, ...more },
    );
    const report = JSON.parse(stdout) as ValidationReport;
    const problems = report.findings.filter((f) => f.status === "fail" || f.status === "warn");
    return { code, problems, snapshots: report.snapshots?.map((s) => [s.as_of, s.anchored]) };
  }

  it("publishes each snapshot once, though the reply to a command was lost", async () => {
    const real = globalThis.fetch;
    let submits = 0;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      const answer = await real(...args);
      if (String(args[0]).includes("/v2/commands/") && ++submits === 2)
        throw new TypeError("fetch failed");
      return answer;
    });
    await serve(async (sweep) => expect(sweep).toBe("failed"));
    vi.unstubAllGlobals();
    expect(submits).toBe(2);

    await serve(async (sweep) => {
      expect(sweep).toBe("ok");
      const days = Array.from({ length: DAYS }, (_, i) => [
        `${day(DAYS - 1 - i)}T00:00:00Z`,
        "anchored",
      ]);
      expect(await validate()).toEqual({ code: 0, problems: [], snapshots: days });
    });
  });

  it("publishes a correction and an observer, and every reader confirms the feed", async () => {
    const person = ["--reason", "late upload", "--author", "ops@example.com"];
    const series = "example-warehouse/stock:grade=standard";
    const filed = await cadf(["correct", START, "--series", series, ...person], undefined, env);
    expect(filed).toMatchObject({ code: 0, stderr: "" });

    const change = { CADF_OBSERVERS: parties.observer, STOCK: "900" };
    await serve(async (sweep) => {
      expect(sweep).toBe("ok");
      const passed = { code: 0, problems: [] };
      expect(await validate()).toMatchObject(passed);
      expect(await validate([], { CADF_LEDGER_READ_AS: parties.observer })).toMatchObject(passed);
      expect(await validate([], { CADF_LEDGER_READ_AS: "*" })).toMatchObject(passed);
      const checker = { CADF_LEDGER_ACT_AS: parties.other };
      expect(await validate(["--disclosure"], checker)).toMatchObject(passed);
      // The ledger shows a declaration to its stakeholders alone.
      const stranger = await validate([], { CADF_LEDGER_READ_AS: parties.other });
      expect(stranger.code).toBe(1);

      const url = env.CADF_BASE_URL as string;
      const exported = async (args: string[], more: Record<string, string> = {}) => {
        const run = await cadf(["export", url, "--ledger", ...args], undefined, {
          ...env,
          ...more,
        });
        expect(run).toMatchObject({ code: 0 });
        return run.stdout.trimEnd().split("\n");
      };
      const rows = (await exported([])).map((row) => JSON.parse(row) as CadfItem);
      expect(rows).toHaveLength(3 * DAYS);
      const corrected = rows.find((i) => i.item_id.endsWith(":r2"));
      expect(corrected).toMatchObject({
        as_of: `${START}T00:00:00Z`,
        dimensions: { grade: "standard" },
        value: "900",
      });
      expect(await exported(["--latest", "--disclosure"], checker)).toHaveLength(3);
    }, change);
  });

  it("goes on when an observer change lands after the next snapshot was planned", async () => {
    const own = {
      CADF_STATE_DIR: join(dir, "late"),
      CADF_PUBLISHER_PARTY: await newParty("publisher"),
    };
    type Call = Parameters<typeof fetch>;
    const real = globalThis.fetch;
    const isCommand = ([url]: Call) => String(url).includes("/v2/commands/");
    const lost = () => {
      throw new TypeError("fetch failed");
    };

    // The first snapshot is published, and the run ends before it plans the second.
    let submits = 0;
    vi.stubGlobal("fetch", async (...call: Call) => {
      if (isCommand(call)) submits++;
      else if (submits > 0 && String(call[0]).includes("/v2/state/active-contracts")) lost();
      return real(...call);
    });
    await serve(async (sweep) => {
      expect(sweep).toBe("failed");
      expect(submits).toBe(1);
    }, own);

    // The change that adds the observer is under way when the run gives up.
    let late: Call | null = null;
    vi.stubGlobal("fetch", async (...call: Call) => {
      if (!isCommand(call)) return real(...call);
      late ??= call;
      return lost();
    });
    const watched = { ...own, CADF_OBSERVERS: parties.observer };
    await serve(async (sweep) => {
      expect(sweep).toBe("failed");
      expect(JSON.stringify(late)).toContain("CadfDeclaration_AddObservers");
    }, watched);

    // With the observer taken out again, the second snapshot is planned; then the change lands.
    const landed: number[] = [];
    vi.stubGlobal("fetch", async (...call: Call) => {
      if (isCommand(call) && late) {
        const change = late;
        late = null;
        landed.push((await real(...change)).status);
      }
      return real(...call);
    });
    await serve(async (sweep) => {
      expect(sweep).toBe("ok");
      expect(landed).toEqual([200]);
      expect(await validate()).toMatchObject({ code: 0, problems: [] });
    }, own);
  });

  it("anchors and checks a feed in full mode", async () => {
    const full = { CADF_MODE: "full", CADF_STATE_DIR: join(dir, "full"), CADF_FEED_START: day(1) };
    const publisher = { CADF_PUBLISHER_PARTY: await newParty("publisher") };
    await serve(
      async (sweep) => {
        expect(sweep).toBe("ok");
        const checker = { CADF_LEDGER_ACT_AS: parties.other };
        expect(await validate()).toMatchObject({ code: 0, problems: [] });
        expect(await validate(["--disclosure"], checker)).toMatchObject({ code: 0, problems: [] });
      },
      { ...full, ...publisher },
    );
  });
});
