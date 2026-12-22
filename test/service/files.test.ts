import { describe, expect, it } from "vitest";
import { renameOver } from "../../src/service/files.js";

describe("renameOver", () => {
  /** A rename that fails with `code` the first `times` times. */
  const refusing = (code: string, times: number) => {
    const calls: string[][] = [];
    const move = async (from: unknown, to: unknown) => {
      calls.push([String(from), String(to)]);
      if (calls.length <= times) throw Object.assign(new Error(code), { code });
    };
    return { calls, move };
  };

  it("tries again on Windows while another program has the file open", async () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const { calls, move } = refusing(code, 2);
      await renameOver("a.tmp", "a", move, "win32");
      expect(calls, code).toEqual(Array(3).fill(["a.tmp", "a"]));
    }
  });

  it("gives up after about a second", async () => {
    const { calls, move } = refusing("EBUSY", Infinity);
    await expect(renameOver("a.tmp", "a", move, "win32")).rejects.toThrow("EBUSY");
    expect(calls).toHaveLength(8);
  });

  it("does not repeat any other failure, nor on another system", async () => {
    const full = refusing("ENOSPC", 1);
    await expect(renameOver("a.tmp", "a", full.move, "win32")).rejects.toThrow("ENOSPC");
    const linux = refusing("EPERM", 1);
    await expect(renameOver("a.tmp", "a", linux.move, "linux")).rejects.toThrow("EPERM");
    expect([full.calls.length, linux.calls.length]).toEqual([1, 1]);
  });
});
