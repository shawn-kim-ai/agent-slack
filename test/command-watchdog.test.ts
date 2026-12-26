import { describe, expect, test } from "bun:test";
import { shouldStartCommandWatchdog } from "../src/cli/command-watchdog.ts";

describe("shouldStartCommandWatchdog", () => {
  test("allows time for interactive compose but guards CI direct sends", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      for (const args of [
        ["message", "compose"],
        ["--safe-mode", "message", "compose"],
        ["message", "--safe-mode", "compose"],
      ]) {
        expect(shouldStartCommandWatchdog(args, platform, false)).toBe(false);
        expect(shouldStartCommandWatchdog(args, platform, true)).toBe(true);
      }
      expect(shouldStartCommandWatchdog(["message", "send", "compose"], platform, false)).toBe(
        true,
      );
    }
  });

  test("guards regular commands", () => {
    expect(shouldStartCommandWatchdog(["message", "send", "#general", "hi"])).toBe(true);
    expect(
      shouldStartCommandWatchdog(["--safe-mode", "message", "send", "#general", "hi"], "darwin"),
    ).toBe(true);
  });

  test("skips commands that wait on the user", () => {
    expect(shouldStartCommandWatchdog([])).toBe(false);
    expect(shouldStartCommandWatchdog(["update"])).toBe(false);
    expect(shouldStartCommandWatchdog(["message", "draft", "#general"])).toBe(false);
    expect(shouldStartCommandWatchdog(["auth", "import-desktop"], "darwin")).toBe(false);
    expect(shouldStartCommandWatchdog(["auth", "import-brave"], "darwin")).toBe(false);
  });

  test("ignores global flags before the command", () => {
    expect(shouldStartCommandWatchdog(["--safe-mode", "auth", "import-desktop"], "darwin")).toBe(
      false,
    );
    expect(shouldStartCommandWatchdog(["--safe-mode", "auth", "import-brave"], "darwin")).toBe(
      false,
    );
    expect(
      shouldStartCommandWatchdog(["--safe-mode", "message", "draft", "#general"], "darwin"),
    ).toBe(false);
  });

  test("ignores safe mode between auth and the import command", () => {
    for (const command of ["import-desktop", "import-brave"]) {
      expect(shouldStartCommandWatchdog(["auth", "--safe-mode", command], "darwin")).toBe(false);
    }
    expect(shouldStartCommandWatchdog(["auth", "--safe-mode", "list"], "darwin")).toBe(true);
  });

  test("keeps the watchdog on for imports outside macOS", () => {
    for (const platform of ["linux", "win32"] as const) {
      expect(shouldStartCommandWatchdog(["auth", "import-desktop"], platform)).toBe(true);
      expect(shouldStartCommandWatchdog(["auth", "import-brave"], platform)).toBe(true);
      expect(shouldStartCommandWatchdog(["--safe-mode", "auth", "import-desktop"], platform)).toBe(
        true,
      );
    }
  });
});
