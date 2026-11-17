import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execCommandFor, TEMPORARY_EXEC_ERROR } from "./exec-command";

const tmpDir = os.tmpdir();
const platform = process.platform;
const permanent = path.resolve(tmpDir, "..", "opt-freelens", "freelens");

describe("execCommandFor", () => {
  it("uses the executable when Freelens is not an AppImage", () => {
    expect(execCommandFor({ execPath: permanent, appImage: undefined, tmpDir, platform })).toEqual({
      command: permanent,
    });
  });

  it("uses the AppImage file, not its temporary mount", () => {
    const mount = path.join(tmpDir, ".mount_FreelaXYZ", "freelens");
    const appImage = path.resolve(tmpDir, "..", "apps", "Freelens.AppImage");
    expect(execCommandFor({ execPath: mount, appImage, tmpDir, platform })).toEqual({ command: appImage });
  });

  it.each([
    ["an executable in the temporary folder", path.join(tmpDir, ".mount_X", "freelens"), undefined],
    ["an AppImage in the temporary folder", permanent, path.join(tmpDir, "Freelens.AppImage")],
    ["a relative AppImage path", permanent, "Freelens.AppImage"],
  ])("refuses %s", (_name, execPath, appImage) => {
    expect(execCommandFor({ execPath, appImage, tmpDir, platform })).toEqual({ error: TEMPORARY_EXEC_ERROR });
  });

  it("does not count a sibling whose name starts like the temporary folder as inside it", () => {
    const sibling = `${path.resolve(tmpDir)}-other${path.sep}freelens`;
    expect(execCommandFor({ execPath: sibling, appImage: undefined, tmpDir, platform })).toEqual({ command: sibling });
  });
});
