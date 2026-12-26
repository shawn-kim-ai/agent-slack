import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { getAppDir } from "./app-dir.ts";
import { readJsonFile, writeJsonFile } from "./fs.ts";
import { getPackageVersion } from "./version.ts";

const REPO = "stablyai/agent-slack";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RETRY_INTERVAL_MS = 60 * 60 * 1000; // after a failed refresh
export const UPDATE_REFRESH_COMMAND = "update-refresh";

type UpdateCheckCache = {
  latest_version: string;
  checked_at: number; // epoch ms
};

type GitHubRelease = {
  tag_name: string;
  assets: { name: string; browser_download_url: string }[];
};

function getCachePath(): string {
  return join(getAppDir(), "update-check.json");
}

/**
 * Compare two semver strings. Returns:
 *   negative if a < b, 0 if equal, positive if a > b
 */
export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/**
 * Fetch the latest release version from GitHub.
 * Returns null on any network/API error (never throws).
 */
export async function fetchLatestVersion(): Promise<string | null> {
  try {
    const resp = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "agent-slack-updater" },
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      return null;
    }
    const data = (await resp.json()) as GitHubRelease;
    return data.tag_name?.replace(/^v/, "") ?? null;
  } catch {
    return null;
  }
}

/**
 * Fetch the latest release from GitHub and cache it for the background notice.
 *
 * @returns `{ current, latest, updateAvailable }` or null on error.
 */
export async function checkForUpdate(): Promise<{
  current: string;
  latest: string;
  update_available: boolean;
} | null> {
  const current = getPackageVersion();
  const latest = await fetchLatestVersion();
  if (!latest) {
    return null;
  }

  // Persist cache (best-effort, never throw)
  try {
    await writeJsonFile(getCachePath(), {
      latest_version: latest,
      checked_at: Date.now(),
    } satisfies UpdateCheckCache);
  } catch {
    // ignore
  }

  return {
    current,
    latest,
    update_available: compareSemver(latest, current) > 0,
  };
}

export type InstallMethod = "binary" | "npm" | "bun";

function executableBaseName(execPath: string): string {
  return (execPath.includes("\\") ? win32.basename(execPath) : basename(execPath)).toLowerCase();
}

/**
 * Detect how agent-slack was installed so we can use the right update strategy.
 *
 * - "npm"    → running via Node.js (npm install -g agent-slack)
 * - "bun"    → running via Bun runtime (bun install -g agent-slack / bunx)
 * - "binary" → standalone compiled binary (GitHub release)
 */
export function detectInstallMethod(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): InstallMethod {
  const execName = executableBaseName(execPath);

  // Running under Bun runtime (bun install -g, bunx, bun run, etc.)
  // Note: compiled bun binaries also have process.versions.bun set,
  // so we check that the executable is actually the bun runtime itself.
  if (process.versions.bun && (execName === "bun" || execName === "bun.exe")) {
    return "bun";
  }

  // Running under Node.js (npm install -g, npx, etc.)
  if (["node", "nodejs", "node.exe"].includes(execName) || env.npm_execpath) {
    return "npm";
  }

  // Standalone compiled binary
  return "binary";
}

/**
 * Return the shell command a user should run to update, based on install method.
 */
export function getUpdateCommand(method?: InstallMethod): string {
  const m = method ?? detectInstallMethod();
  switch (m) {
    case "npm":
      return "npm install -g agent-slack@latest";
    case "bun":
      return "bun install -g agent-slack@latest";
    case "binary":
      return "agent-slack update";
  }
}

/**
 * Update via a package manager (npm or bun).
 * Spawns the package manager synchronously and returns the result.
 */
export function performPackageManagerUpdate(method: "npm" | "bun"): {
  success: boolean;
  message: string;
} {
  const cmd = getUpdateCommand(method);
  try {
    execSync(cmd, { stdio: ["inherit", "pipe", "inherit"] });
    return { success: true, message: `Updated agent-slack via: ${cmd}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, message: `Failed to run "${cmd}": ${msg}` };
  }
}

function detectPlatformAsset(): string {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const archMap: Record<string, string> = { x64: "x64", arm64: "arm64" };
  const arch = archMap[process.arch] ?? process.arch;
  const ext = platform === "windows" ? ".exe" : "";
  return `agent-slack-${platform}-${arch}${ext}`;
}

async function sha256(filePath: string): Promise<string> {
  const data = await readFile(filePath);
  return createHash("sha256").update(data).digest("hex");
}

export type ReplaceBinaryOps = {
  rename: (src: string, dest: string) => Promise<void>;
  copyFile: (src: string, dest: string) => Promise<void>;
  chmod: (path: string, mode: number) => Promise<void>;
  rm: (path: string, options?: { force?: boolean }) => Promise<void>;
};

export async function replaceBinaryFile(input: {
  sourcePath: string;
  targetPath: string;
  platform?: NodeJS.Platform;
  ops?: ReplaceBinaryOps;
}): Promise<{ backupCleanupDeferred: boolean }> {
  const targetPlatform = input.platform ?? process.platform;
  const ops: ReplaceBinaryOps = input.ops ?? { rename, copyFile, chmod, rm };
  const stagedPath = `${input.targetPath}.new`;
  const backupPath = `${input.targetPath}.bak`;

  // 1. Stage the new binary on the same volume before touching the live binary.
  await ops.copyFile(input.sourcePath, stagedPath);
  try {
    if (targetPlatform !== "win32") {
      await ops.chmod(stagedPath, 0o755);
    }
  } catch (err) {
    await ops.rm(stagedPath, { force: true }).catch(() => {});
    throw err;
  }

  // 2. Move current -> backup, then atomically rename staged -> current.
  try {
    await ops.rename(input.targetPath, backupPath);
  } catch (err) {
    await ops.rm(stagedPath, { force: true }).catch(() => {});
    throw err;
  }

  try {
    await ops.rename(stagedPath, input.targetPath);
  } catch (err) {
    await ops.rm(stagedPath, { force: true }).catch(() => {});
    try {
      await ops.rename(backupPath, input.targetPath);
    } catch (restoreErr) {
      throw new Error(
        `Failed to install updated binary and failed to restore backup; recover manually from "${backupPath}".`,
        { cause: new AggregateError([err, restoreErr], "update and rollback both failed") },
      );
    }
    throw err;
  }

  // 3. Remove backup; on Windows, a running .exe cannot be unlinked until exit.
  try {
    await ops.rm(backupPath, { force: true });
    return { backupCleanupDeferred: false };
  } catch (err) {
    if (targetPlatform === "win32") {
      return { backupCleanupDeferred: true };
    }
    throw err;
  }
}

/**
 * Best-effort cleanup of a stale `.bak` binary left behind by a previous
 * Windows self-update. Runs synchronously only when the file exists so short
 * commands (`--version`, `--help`) reliably clean it up.
 */
export function cleanupStaleBackupBinary(
  execPath: string = process.execPath,
  targetPlatform: NodeJS.Platform = process.platform,
): void {
  if (targetPlatform !== "win32") {
    return;
  }
  const execName = executableBaseName(execPath);
  if (["bun", "bun.exe", "node", "nodejs", "node.exe"].includes(execName)) {
    return;
  }
  const backupPath = `${execPath}.bak`;
  if (!existsSync(backupPath)) {
    return;
  }
  try {
    unlinkSync(backupPath);
  } catch {
    // ignore if still locked
  }
}

/**
 * Download, verify, and replace the current binary with the latest release.
 * Returns `true` on success.
 */
export async function performUpdate(
  latest: string,
): Promise<{ success: boolean; message: string }> {
  const asset = detectPlatformAsset();
  const tag = `v${latest}`;
  const baseUrl = `https://github.com/${REPO}/releases/download/${tag}`;

  const tmp = join(tmpdir(), `agent-slack-update-${Date.now()}`);
  await mkdir(tmp, { recursive: true });

  const binTmp = join(tmp, asset);
  const sumsTmp = join(tmp, "checksums-sha256.txt");

  try {
    // Download binary + checksums in parallel
    const [binResp, sumsResp] = await Promise.all([
      fetch(`${baseUrl}/${asset}`, { signal: AbortSignal.timeout(120_000) }),
      fetch(`${baseUrl}/checksums-sha256.txt`, { signal: AbortSignal.timeout(30_000) }),
    ]);

    if (!binResp.ok) {
      return { success: false, message: `Failed to download ${asset}: HTTP ${binResp.status}` };
    }
    if (!sumsResp.ok) {
      return { success: false, message: `Failed to download checksums: HTTP ${sumsResp.status}` };
    }

    await writeFile(binTmp, Buffer.from(await binResp.arrayBuffer()));
    const sumsText = await sumsResp.text();
    await writeFile(sumsTmp, sumsText);

    // Verify checksum
    const expected = sumsText
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .find((parts) => parts[1] === asset)?.[0];

    if (!expected) {
      return { success: false, message: `Checksum not found for ${asset} in release checksums` };
    }

    const actual = await sha256(binTmp);
    if (actual !== expected) {
      return { success: false, message: `Checksum mismatch: expected ${expected}, got ${actual}` };
    }

    // Ad-hoc codesign on macOS — required for Gatekeeper on modern macOS.
    // Cross-compiled Mach-O binaries may carry an invalid signature that
    // causes macOS to SIGKILL (Killed: 9) on launch.
    if (process.platform === "darwin") {
      try {
        execSync(`codesign --remove-signature ${JSON.stringify(binTmp)}`, {
          stdio: "ignore",
        });
        execSync(`codesign --sign - ${JSON.stringify(binTmp)}`, {
          stdio: "ignore",
        });
      } catch {
        // codesign should always be available on macOS, but don't block the
        // update if it somehow fails — the binary may still work.
      }
    }

    // Replace current binary
    await replaceBinaryFile({
      sourcePath: binTmp,
      targetPath: process.execPath,
    });

    return { success: true, message: `Updated agent-slack to ${latest}` };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Run `update-refresh` in a detached process, so that no command waits for GitHub.
 * At most one process per RETRY_INTERVAL_MS, however many commands run at once.
 */
async function startDetachedRefresh(): Promise<void> {
  const dir = getAppDir();
  const prefix = "update-check.claim-";
  const claim = `${prefix}${Math.floor(Date.now() / RETRY_INTERVAL_MS)}`;
  await mkdir(dir, { recursive: true });
  // Exclusive create: one winner. It throws for the others and for an unwritable directory.
  await writeFile(join(dir, claim), "", { flag: "wx" });
  for (const name of await readdir(dir)) {
    if (name.startsWith(prefix) && name !== claim) {
      await rm(join(dir, name), { force: true });
    }
  }
  // A compiled binary's argv[1] is a path inside itself, not a script to pass on.
  const script = process.argv[1]!;
  const runtimeArgs = /^(\/\$bunfs|[a-z]:[\\/]~bun)[\\/]/i.test(script)
    ? []
    : [...process.execArgv, script];
  spawn(process.execPath, [...runtimeArgs, UPDATE_REFRESH_COMMAND], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  })
    .on("error", () => {})
    .unref();
}

/**
 * Background update check. Writes a notice to stderr if the cached latest release is
 * newer, and refreshes a stale cache in a detached process. Swallows all errors silently.
 * Disable with AGENT_SLACK_NO_UPDATE_CHECK=1.
 */
export async function backgroundUpdateCheck(): Promise<void> {
  if (process.env.AGENT_SLACK_NO_UPDATE_CHECK === "1") {
    return;
  }
  try {
    const current = getPackageVersion();
    const cached = await readJsonFile<UpdateCheckCache>(getCachePath());
    const latest = typeof cached?.latest_version === "string" ? cached.latest_version : current;
    if (compareSemver(latest, current) > 0) {
      const cmd = getUpdateCommand();
      process.stderr.write(
        `\nUpdate available: ${current} → ${latest}. Run "${cmd}" to upgrade.\n`,
      );
    }
    // A corrupt or missing checked_at counts as stale.
    if (!(Date.now() - Number(cached?.checked_at) < CHECK_INTERVAL_MS)) {
      await startDetachedRefresh();
    }
  } catch {
    // never interfere with normal operation
  }
}
