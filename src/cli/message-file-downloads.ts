import type { SlackAuth } from "../slack/client.ts";
import type { SlackMessageSummary } from "../slack/messages.ts";
import { ensureDownloadsDir } from "../lib/tmp-paths.ts";
import { type DownloadResult, SlackDownloadError, writeDownloadErrorFile } from "../slack/files.ts";
import { DOWNLOAD_CONCURRENCY, createDownloader } from "../slack/parallel-download.ts";
import { mapLimit } from "../lib/map-limit.ts";
import type { ListedFile } from "../slack/message-compact.ts";
import { htmlToMarkdown } from "../slack/html-to-md.ts";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

function inferFileExtension(file: {
  mimetype?: string;
  filetype?: string;
  name?: string;
  title?: string;
}): string | null {
  const mt = (file.mimetype || "").toLowerCase();
  const ft = (file.filetype || "").toLowerCase();

  if (mt === "image/png" || ft === "png") {
    return "png";
  }
  if (mt === "image/jpeg" || mt === "image/jpg" || ft === "jpg" || ft === "jpeg") {
    return "jpg";
  }
  if (mt === "image/webp" || ft === "webp") {
    return "webp";
  }
  if (mt === "image/gif" || ft === "gif") {
    return "gif";
  }

  if (mt === "text/plain" || ft === "text") {
    return "txt";
  }
  if (mt === "text/markdown" || ft === "markdown" || ft === "md") {
    return "md";
  }
  if (mt === "application/json" || ft === "json") {
    return "json";
  }

  const name = file.name || file.title || "";
  const match = name.match(/\.([A-Za-z0-9]{1,10})$/);
  return match ? match[1]!.toLowerCase() : null;
}

const CANVAS_MODES = new Set(["canvas", "quip", "docs"]);

function looksLikeAuthPage(html: string): boolean {
  return /<form[^>]+signin|data-qa="signin|<title>[^<]*Sign\s*in/i.test(html);
}

async function downloadCanvasAsMarkdown(input: {
  auth: SlackAuth;
  fileId: string;
  url: string;
  destDir: string;
  size?: number;
  download: ReturnType<typeof createDownloader>;
}): Promise<string> {
  const download = await input.download(
    {
      auth: input.auth,
      url: input.url,
      destDir: input.destDir,
      preferredName: `${input.fileId}.html`,
      options: { allowHtml: true },
    },
    input.size,
  );
  if (!download.ok) {
    throw new SlackDownloadError(download.error, download.httpStatus);
  }
  const html = await readFile(download.path, "utf8");
  if (looksLikeAuthPage(html)) {
    throw new SlackDownloadError(
      "Downloaded auth/login page instead of canvas content (token may be expired)",
    );
  }

  const markdown = htmlToMarkdown(html).trim();
  const safeName = `${input.fileId.replace(/[\\/<>"|?*]/g, "_")}.md`;
  const markdownPath = join(input.destDir, safeName);
  await writeFile(markdownPath, markdown, "utf8");
  return markdownPath;
}

export async function downloadMessageFiles(input: {
  auth: SlackAuth;
  messages: SlackMessageSummary[];
  download?: boolean;
}): Promise<Record<string, ListedFile>> {
  if (input.download === false) {
    // List the files a download run would list: those with a URL.
    return Object.fromEntries(
      input.messages
        .flatMap((m) => m.files ?? [])
        .filter((f) => f.url_private_download || f.url_private)
        .map((f) => [f.id, { ok: true }]),
    );
  }
  const downloadedPaths: Record<string, DownloadResult> = {};
  const downloadsDir = await ensureDownloadsDir();

  const unique = new Map<string, NonNullable<SlackMessageSummary["files"]>[number]>();
  for (const file of input.messages.flatMap((message) => message.files ?? [])) {
    if (!unique.has(file.id) && (file.url_private_download || file.url_private)) {
      unique.set(file.id, file);
    }
  }
  const files = [...unique.values()];
  const warnings: (string | undefined)[] = [];

  const download = createDownloader();
  let failure: { error: unknown } | undefined;

  // Never rejects: an unexpected error is thrown only after the active downloads have settled.
  await mapLimit(files, DOWNLOAD_CONCURRENCY, async (file, index) => {
    if (failure) {
      return;
    }
    try {
      const isCanvas = file.mode != null && CANVAS_MODES.has(file.mode);
      const url = (
        isCanvas
          ? file.url_private || file.url_private_download
          : file.url_private_download || file.url_private
      )!;

      if (isCanvas) {
        try {
          const path = await downloadCanvasAsMarkdown({
            auth: input.auth,
            fileId: file.id,
            url,
            destDir: downloadsDir,
            size: file.size,
            download,
          });
          downloadedPaths[file.id] = { ok: true, path };
        } catch (err) {
          if (!(err instanceof SlackDownloadError)) {
            throw err;
          }
          const path = await writeDownloadErrorFile({
            destDir: downloadsDir,
            fileId: file.id,
            error: err.message,
          });
          downloadedPaths[file.id] = {
            ok: false,
            error: err.message,
            httpStatus: err.httpStatus,
            path,
          };
          warnings[index] = `Warning: skipping file ${file.id}: ${err.message}`;
        }
      } else {
        const ext = inferFileExtension(file);
        const result = await download(
          {
            auth: input.auth,
            url,
            destDir: downloadsDir,
            preferredName: `${file.id}${ext ? `.${ext}` : ""}`,
          },
          file.size,
        );
        if (!result.ok) {
          downloadedPaths[file.id] = {
            ...result,
            path: await writeDownloadErrorFile({
              destDir: downloadsDir,
              fileId: file.id,
              error: result.error,
            }),
          };
          warnings[index] = `Warning: skipping file ${file.id}: ${result.error}`;
        } else {
          downloadedPaths[file.id] = result;
        }
      }
    } catch (error) {
      failure ??= { error };
    }
  });

  // Print in message order, not completion order.
  for (const warning of warnings) {
    if (warning) {
      console.error(warning);
    }
  }
  if (failure) {
    throw failure.error;
  }

  return downloadedPaths;
}
