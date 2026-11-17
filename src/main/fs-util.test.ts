import { describe, expect, it, vi } from "vitest";
import { renameWithRetry } from "./fs-util";

describe("renameWithRetry", () => {
  const busy = (code: string) => Object.assign(new Error(code), { code });

  it("retries a rename that Windows refuses while another process holds the target", async () => {
    const rename = vi
      .fn()
      .mockRejectedValueOnce(busy("EBUSY"))
      .mockRejectedValueOnce(busy("EPERM"))
      .mockResolvedValue(undefined);
    await renameWithRetry("a", "b", { rename, platform: "win32", delaysMs: [0, 0, 0] });
    expect(rename).toHaveBeenCalledTimes(3);
  });

  it("gives up after the last delay with the original error", async () => {
    const rename = vi.fn().mockRejectedValue(busy("EBUSY"));
    await expect(renameWithRetry("a", "b", { rename, platform: "win32", delaysMs: [0, 0] })).rejects.toMatchObject({
      code: "EBUSY",
    });
    expect(rename).toHaveBeenCalledTimes(3);
  });

  it("does not retry other errors, or on other platforms", async () => {
    const enoent = vi.fn().mockRejectedValue(busy("ENOENT"));
    await expect(renameWithRetry("a", "b", { rename: enoent, platform: "win32", delaysMs: [0] })).rejects.toThrow();
    expect(enoent).toHaveBeenCalledTimes(1);
    const posix = vi.fn().mockRejectedValue(busy("EPERM"));
    await expect(renameWithRetry("a", "b", { rename: posix, platform: "darwin", delaysMs: [0] })).rejects.toThrow();
    expect(posix).toHaveBeenCalledTimes(1);
  });
});
