import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execCommandFor, TEMPORARY_EXEC_ERROR } from "./exec-command";

const tmpDir = os.tmpdir();
const platform = process.platform;
const permanent = path.resolve(tmpDir, "..", "opt-freelens", "freelens");
const noFile = () => false;

describe("execCommandFor", () => {
  it("uses the executable when Freelens is not an AppImage", () => {
    expect(
      execCommandFor({ execPath: permanent, appImage: undefined, appDir: undefined, isFile: noFile, tmpDir, platform }),
    ).toEqual({ command: permanent });
  });

  it.each([
    ["an executable in the temporary folder", path.join(tmpDir, ".mount_X", "freelens")],
    ["a relative executable", "freelens"],
  ])("refuses %s", (_name, execPath) => {
    expect(
      execCommandFor({ execPath, appImage: undefined, appDir: undefined, isFile: noFile, tmpDir, platform }),
    ).toEqual({ error: TEMPORARY_EXEC_ERROR });
  });

  it("does not count a sibling whose name starts like the temporary folder as inside it", () => {
    const sibling = `${path.resolve(tmpDir)}-other${path.sep}freelens`;
    expect(
      execCommandFor({ execPath: sibling, appImage: undefined, appDir: undefined, isFile: noFile, tmpDir, platform }),
    ).toEqual({ command: sibling });
  });

  describe("on Linux", () => {
    const linux = { tmpDir: "/tmp", platform: "linux" as const };
    const mount = "/tmp/.mount_FreelaXYZ";
    const execPath = `${mount}/freelens`;
    const appImage = "/home/u/apps/Freelens.AppImage";
    const isFile = (p: string) => p === appImage;

    it("uses the AppImage file for a real Freelens AppImage: APPDIR holds the executable and APPIMAGE is a file", () => {
      expect(execCommandFor({ ...linux, execPath, appImage, appDir: mount, isFile })).toEqual({ command: appImage });
    });

    it.each([
      ["APPDIR is not set", undefined, appImage, isFile],
      ["APPDIR does not hold the executable", "/tmp/.mount_Other", appImage, isFile],
      ["APPIMAGE is not a file", mount, appImage, noFile],
      ["APPIMAGE is relative", mount, "Freelens.AppImage", () => true],
    ])("falls back to the executable when %s, which the temp-folder check then refuses", (_name, appDir, img, file) => {
      expect(execCommandFor({ ...linux, execPath, appImage: img, appDir, isFile: file })).toEqual({
        error: TEMPORARY_EXEC_ERROR,
      });
    });

    it("writes the executable of a deb or tarball install started with a foreign APPIMAGE in its environment", () => {
      expect(execCommandFor({ ...linux, execPath: "/opt/Freelens/freelens", appImage, appDir: mount, isFile })).toEqual(
        { command: "/opt/Freelens/freelens" },
      );
    });

    it("refuses an AppImage file inside the temporary folder", () => {
      const inTmp = "/tmp/Freelens.AppImage";
      expect(
        execCommandFor({ ...linux, execPath, appImage: inTmp, appDir: mount, isFile: (p) => p === inTmp }),
      ).toEqual({ error: TEMPORARY_EXEC_ERROR });
    });
  });

  it("ignores AppImage variables on Windows", () => {
    const execPath = "C:\\Program Files\\Freelens\\Freelens.exe";
    expect(
      execCommandFor({
        execPath,
        appImage: "C:\\apps\\Freelens.AppImage",
        appDir: "C:\\Program Files\\Freelens",
        isFile: () => true,
        tmpDir: "C:\\Users\\u\\AppData\\Local\\Temp",
        platform: "win32",
      }),
    ).toEqual({ command: execPath });
  });
});
