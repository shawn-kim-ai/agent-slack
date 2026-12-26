import { open, readFile, stat, realpath } from "node:fs/promises";
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import type { SlackApiClient } from "./client.ts";
import { asArray, getString, isRecord } from "../lib/object-type-guards.ts";

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB — Slack's upload limit
// Small files are snapshotted: Node fails a file-backed Blob if the file changes mid-upload.
const SNAPSHOT_LIMIT = 10 * 1024 * 1024;

async function readUploadBody(path: string, size: number): Promise<Buffer | Blob> {
  if (size <= SNAPSHOT_LIMIT) {
    return readFile(path);
  }
  // openAsBlob reads lazily; open once so an unreadable file fails before Slack is called.
  await (await open(path, "r")).close();
  return openAsBlob(path);
}

/**
 * Stage a local file for Slack's two-step upload: validate the path/size,
 * reserve an upload URL, and POST the bytes. Returns the reserved file id
 * and filename. The caller finalizes the upload via
 * `files.completeUploadExternal` — until then Slack discards a staged but
 * uncompleted upload, so a staging failure leaves nothing behind.
 */
async function stageFileUpload(input: {
  client: SlackApiClient;
  filePath: string;
}): Promise<{ fileId: string; filename: string }> {
  const resolvedPath = await realpath(input.filePath);
  const fileStats = await stat(resolvedPath);
  if (!fileStats.isFile()) {
    throw new Error(`Attachment path is not a file: ${input.filePath}`);
  }
  if (fileStats.size > MAX_FILE_SIZE) {
    throw new Error(
      `File too large (${Math.round(fileStats.size / 1024 / 1024)}MB). Slack allows up to 100MB.`,
    );
  }

  const body = await readUploadBody(resolvedPath, fileStats.size);
  const length = body instanceof Blob ? body.size : body.length;
  const filename = basename(resolvedPath);

  const uploadInitResp = await input.client.api("files.getUploadURLExternal", {
    filename,
    length,
  });

  if (isRecord(uploadInitResp) && uploadInitResp.ok === false) {
    const errMsg = typeof uploadInitResp.error === "string" ? uploadInitResp.error : "unknown";
    throw new Error(`Slack files.getUploadURLExternal failed: ${errMsg}`);
  }

  const uploadUrl = getString(uploadInitResp.upload_url);
  const fileId = getString(uploadInitResp.file_id);
  if (!uploadUrl || !fileId) {
    throw new Error("Slack did not return an upload URL for file attachment");
  }

  const uploadResp = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(length),
    },
    body,
  });
  if (!uploadResp.ok) {
    const body = await uploadResp.text().catch(() => "");
    throw new Error(
      `Failed to upload attachment bytes (HTTP ${uploadResp.status})${body ? `: ${body}` : ""}`,
    );
  }

  return { fileId, filename };
}

function ensureCompleteOk(resp: unknown): void {
  if (!isRecord(resp) || resp.ok !== true) {
    const errMsg = isRecord(resp) && typeof resp.error === "string" ? resp.error : "unknown";
    throw new Error(`Slack files.completeUploadExternal failed: ${errMsg}`);
  }
}

/**
 * File ids from a `files.completeUploadExternal` response, positionally aligned
 * with the `files` array that was sent. Entries Slack omits an id for stay
 * `undefined` in place — never compacted — so callers can index straight into
 * this against their own staged list without shifting ids between files.
 */
function completedFileIds(resp: unknown): (string | undefined)[] | undefined {
  if (!isRecord(resp)) {
    return undefined;
  }
  const files = asArray(resp.files);
  if (files.length === 0) {
    return undefined;
  }
  return files.map((f) => (isRecord(f) ? getString(f.id) || undefined : undefined));
}

async function stageFileUploads(input: {
  client: SlackApiClient;
  filePaths: string[];
}): Promise<{ id: string; title: string }[]> {
  const files: { id: string; title: string }[] = [];
  for (const filePath of input.filePaths) {
    const { fileId, filename } = await stageFileUpload({ client: input.client, filePath });
    files.push({ id: fileId, title: filename });
  }
  return files;
}

export async function uploadLocalFilesToSlack(input: {
  client: SlackApiClient;
  channelId: string;
  filePaths: string[];
  threadTs?: string;
  initialComment?: string;
  blocks?: unknown[] | null;
}): Promise<void> {
  const files = await stageFileUploads(input);

  const completeResp = await input.client.api("files.completeUploadExternal", {
    files,
    channel_id: input.channelId,
    thread_ts: input.threadTs,
    ...(input.blocks
      ? { blocks: input.blocks }
      : { initial_comment: input.initialComment?.trim() || undefined }),
  });

  ensureCompleteOk(completeResp);
}

/**
 * Upload local files for a draft without binding them to a message. Files are
 * staged one at a time; only after every file stages successfully are they
 * completed together in a single `files.completeUploadExternal` call (no
 * `channel_id`, so they stay private). Because completion runs only after all
 * staging succeeded, a failed stage leaves nothing completed and Slack
 * discards the staged-but-uncompleted uploads — no orphaned private files.
 */
export async function uploadFilesForDraft(input: {
  client: SlackApiClient;
  filePaths: string[];
}): Promise<string[]> {
  const files = await stageFileUploads(input);

  const completeResp = await input.client.api("files.completeUploadExternal", {
    files,
  });

  ensureCompleteOk(completeResp);

  // The completion response is authoritative for the finalized ids, but only
  // trust it positionally when it lines up 1:1 with what we sent. A response
  // of a different length tells us nothing about which id belongs to which
  // file, and guessing there would attach the wrong file to the draft.
  const ids = completedFileIds(completeResp);
  const aligned = ids?.length === files.length ? ids : undefined;
  return files.map((file, i) => aligned?.[i] ?? file.id);
}

/**
 * Best-effort delete of files uploaded for a draft that never got bound to a
 * draft (the drafts.create/update call failed after the upload). Each delete
 * is independent and failures are swallowed — this is cleanup, not a path the
 * caller relies on, so one Slack error must not mask the original failure.
 */
export async function cleanupUploadedDraftFiles(
  client: SlackApiClient,
  fileIds: string[],
): Promise<void> {
  if (fileIds.length === 0) {
    return;
  }
  await Promise.allSettled(fileIds.map((file) => client.api("files.delete", { file })));
}
