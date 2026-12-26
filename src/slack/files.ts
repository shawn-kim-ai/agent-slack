import { copyFile, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { SlackAuth } from "./client.ts";
import { constants, existsSync, rmSync } from "node:fs";
import { getUserAgent } from "../lib/version.ts";

export class SlackDownloadError extends Error {
  constructor(
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "SlackDownloadError";
  }
}

export type DownloadResult =
  | { ok: true; path: string }
  | { ok: false; error: string; httpStatus?: number; path?: string };

let deadline: AbortSignal | undefined;

/** Stops message and search downloads after `ms`, so the command can print before its watchdog. */
export function setDownloadDeadline(ms: number | undefined): void {
  if (ms === undefined) {
    deadline = undefined;
    return;
  }
  const controller = new AbortController();
  const reason = "stopped before the command timeout (AGENT_SLACK_COMMAND_TIMEOUT_MS)";
  setTimeout(() => controller.abort(new Error(reason)), ms).unref();
  deadline = controller.signal;
}

export async function downloadSlackFile(input: {
  auth: SlackAuth;
  url: string;
  destDir: string;
  preferredName?: string;
  options?: { allowHtml?: boolean; stopAtDeadline?: boolean };
}): Promise<string> {
  const { auth, url, destDir, preferredName, options } = input;
  const absDir = resolve(destDir);
  await mkdir(absDir, { recursive: true });
  const name = sanitizeFilename(preferredName || basename(new URL(url).pathname) || "file");
  const path = join(absDir, name);

  if (existsSync(path)) {
    return path;
  }

  const headers: Record<string, string> = {};
  if (auth.auth_type === "standard") {
    headers.Authorization = `Bearer ${auth.token}`;
  } else {
    headers.Authorization = `Bearer ${auth.xoxc_token}`;
    headers.Cookie = `d=${encodeURIComponent(auth.xoxd_cookie)}`;
    headers.Referer = "https://app.slack.com/";
    headers["User-Agent"] = getUserAgent();
  }

  let resp: Response;
  try {
    resp = await fetch(url, { headers, signal: options?.stopAtDeadline ? deadline : undefined });
  } catch (err) {
    throw new SlackDownloadError(
      `Network error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!resp.ok) {
    throw new SlackDownloadError(`Failed to download file (${resp.status})`, resp.status);
  }
  const contentType = resp.headers.get("content-type") || "";
  if (!options?.allowHtml && contentType.includes("text/html")) {
    let text: string;
    try {
      text = await resp.text();
    } catch (err) {
      throw new SlackDownloadError(
        `Failed to read download response body: ${err instanceof Error ? err.message : String(err)}`,
        resp.status,
      );
    }
    throw new SlackDownloadError(
      `Downloaded HTML instead of file (auth likely failed). First bytes: ${JSON.stringify(
        text.slice(0, 120),
      )}`,
      resp.status,
    );
  }
  await removeStaleParts(absDir);
  await saveBody(resp, path);
  return path;
}

// Smaller bodies are buffered: faster than streaming, and the memory cost is bounded.
const BUFFER_LIMIT = 10 * 1024 * 1024;

// Temporary download files carry the writer's pid, so a sweep can tell abandoned from in use.
const PART_NAME = /^\.agent-slack-(\d+)-[0-9a-f]{8}\.part$/;
const STALE_PART_MS = 60 * 60 * 1000;

const partFiles = new Set<string>();
// The command watchdog calls process.exit(), which skips `finally` blocks.
process.on("exit", () => {
  for (const part of partFiles) {
    try {
      rmSync(part, { force: true });
    } catch {
      // A throw here would replace the exit code; a later sweep removes the file.
    }
  }
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Best effort: removes what a killed process left behind. Never fails a download. */
async function removeStaleParts(dir: string): Promise<void> {
  for (const name of await readdir(dir).catch(() => [])) {
    const pid = PART_NAME.exec(name)?.[1];
    if (!pid || isRunning(Number(pid))) {
      continue;
    }
    const part = join(dir, name);
    try {
      if (Date.now() - (await lstat(part)).mtimeMs > STALE_PART_MS) {
        await rm(part, { force: true });
      }
    } catch {
      // Gone already, or held open: try again on a later download.
    }
  }
}

/** Writes to a temporary file first, so a killed process cannot leave a truncated `path`. */
async function saveBody(resp: Response, path: string): Promise<void> {
  const readError = (err: unknown) =>
    new SlackDownloadError(
      `Failed to read download response body: ${err instanceof Error ? err.message : String(err)}`,
      resp.status,
    );
  // The runtime itself rejects a body cut short of Content-Length; the header only picks a branch.
  async function* chunks() {
    try {
      yield* resp.body ?? [];
    } catch (err) {
      throw readError(err);
    }
  }

  const part = join(
    dirname(path),
    `.agent-slack-${process.pid}-${randomBytes(4).toString("hex")}.part`,
  );
  partFiles.add(part);
  try {
    let data: Buffer | AsyncIterable<Uint8Array> = chunks();
    const length = resp.headers.get("content-length");
    if (length && Number(length) <= BUFFER_LIMIT) {
      try {
        data = Buffer.from(await resp.arrayBuffer());
      } catch (err) {
        throw readError(err);
      }
    }
    await writeFile(part, data, { flag: "wx" });
    await publish(part, path);
  } finally {
    await rm(part, { force: true }).catch(() => {});
    partFiles.delete(part);
  }
}

async function publish(part: string, path: string): Promise<void> {
  try {
    await rename(part, path);
  } catch {
    // Rename refused: write the final path directly, as before. COPYFILE_EXCL keeps an existing
    // file, such as another download's that Windows will not replace while it is open.
    try {
      await copyFile(part, path, constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        await rm(path, { force: true });
        throw err;
      }
    }
  }
}

export async function tryDownloadSlackFile(
  input: Parameters<typeof downloadSlackFile>[0],
): Promise<DownloadResult> {
  try {
    const options = { ...input.options, stopAtDeadline: true };
    const path = await downloadSlackFile({ ...input, options });
    return { ok: true, path };
  } catch (err) {
    if (err instanceof SlackDownloadError) {
      return { ok: false, error: err.message, httpStatus: err.httpStatus };
    }
    throw err;
  }
}

export async function writeDownloadErrorFile(input: {
  destDir: string;
  fileId: string;
  error: string;
}): Promise<string> {
  const absDir = resolve(input.destDir);
  await mkdir(absDir, { recursive: true });
  const path = join(absDir, sanitizeFilename(`${input.fileId}.download-error.txt`));
  await writeFile(path, `${input.error}\n`, "utf8");
  return path;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/<>:"|?*]/g, "_");
}
