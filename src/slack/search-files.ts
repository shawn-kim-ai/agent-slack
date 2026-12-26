import type { SlackApiClient, SlackAuth } from "./client.ts";
import { ensureDownloadsDir } from "../lib/tmp-paths.ts";
import { resolveChannelId } from "./channels.ts";
import type { DownloadResult } from "./files.ts";
import { DOWNLOAD_CONCURRENCY, downloadWithRetry } from "./parallel-download.ts";
import { inferExt } from "./search-file-ext.ts";
import { dateToUnixSeconds, resolveUserId } from "./search-query.ts";
import { asArray, getString, isRecord } from "../lib/object-type-guards.ts";

export type ContentType = "any" | "text" | "image" | "snippet" | "file";

type FoundFile = { title?: string; mimetype?: string; mode?: string; path: string };
type Candidate = Omit<FoundFile, "path"> & { id: string; url: string; name: string };

function toCandidate(f: Record<string, unknown>, contentType: ContentType): Candidate[] {
  const mode = getString(f.mode);
  const mimetype = getString(f.mimetype);
  if (!passesFileContentTypeFilter({ mode, mimetype }, contentType)) {
    return [];
  }
  const url = getString(f.url_private_download) ?? getString(f.url_private);
  const id = getString(f.id);
  if (!url || !id) {
    return [];
  }
  const ext = inferExt({
    mimetype,
    filetype: getString(f.filetype),
    name: getString(f.name),
    title: getString(f.title),
  });
  const title = (getString(f.title) || getString(f.name) || "").trim() || undefined;
  return [{ id, url, name: `${id}${ext ? `.${ext}` : ""}`, title, mimetype, mode }];
}

/** Download candidates in parallel until `out` holds `limit` files; a failure lets a later match in. */
async function downloadUntilLimit(input: {
  auth: SlackAuth;
  destDir: string;
  candidates: Candidate[];
  limit: number;
  out: FoundFile[];
}): Promise<void> {
  const { candidates, out } = input;
  // A non-numeric --limit reaches here as NaN and has always meant no limit.
  const limit = input.limit || Number.POSITIVE_INFINITY;
  const byId = new Map<string, Promise<DownloadResult>>();
  for (let next = 0; next < candidates.length && out.length < limit; ) {
    // Never more in flight than are still wanted, so no file is fetched that a serial loop would skip.
    const batch = candidates.slice(next, next + Math.min(DOWNLOAD_CONCURRENCY, limit - out.length));
    next += batch.length;
    const results = await Promise.all(
      batch.map((c) => {
        // A repeated id shares one path, so its downloads run one after the other.
        const run = Promise.resolve(byId.get(c.id)).then(() =>
          downloadWithRetry({
            auth: input.auth,
            url: c.url,
            destDir: input.destDir,
            preferredName: c.name,
          }),
        );
        byId.set(c.id, run);
        return run;
      }),
    );
    for (const [i, result] of results.entries()) {
      const { id, title, mimetype, mode } = batch[i]!;
      if (result.ok) {
        out.push({ title, mimetype, mode, path: result.path });
      } else {
        console.warn(`Warning: skipping file ${id}: ${result.error}`);
      }
    }
  }
}

export async function searchFilesViaSearchApi(
  client: SlackApiClient,
  input: {
    auth: SlackAuth;
    slack_query: string;
    limit: number;
    contentType: ContentType;
    rawMatches: Record<string, unknown>[];
  },
): Promise<FoundFile[]> {
  const matches = input.rawMatches;
  if (matches.length === 0) {
    return [];
  }

  const downloadsDir = await ensureDownloadsDir();
  const out: FoundFile[] = [];
  const candidates = matches.flatMap((f) => toCandidate(f, input.contentType));
  await downloadUntilLimit({
    auth: input.auth,
    destDir: downloadsDir,
    candidates,
    limit: input.limit,
    out,
  });
  return out;
}

export async function searchFilesInChannelsFallback(
  client: SlackApiClient,
  input: {
    auth: SlackAuth;
    query: string;
    channels: string[];
    user?: string;
    after?: string;
    before?: string;
    limit: number;
    contentType: ContentType;
  },
): Promise<FoundFile[]> {
  const channelIds = await Promise.all(input.channels.map((c) => resolveChannelId(client, c)));
  const userId = input.user ? await resolveUserId(client, input.user) : undefined;
  const queryLower = input.query.trim().toLowerCase();

  const ts_from = input.after ? dateToUnixSeconds(input.after, "start") : undefined;
  const ts_to = input.before ? dateToUnixSeconds(input.before, "end") : undefined;

  const downloadsDir = await ensureDownloadsDir();
  const out: FoundFile[] = [];

  for (const channelId of channelIds) {
    let page = 1;
    for (;;) {
      const resp = await client.api("files.list", {
        channel: channelId,
        user: userId,
        ts_from,
        ts_to,
        count: 100,
        page,
      });
      const files = isRecord(resp) ? asArray(resp.files).filter(isRecord) : [];
      if (files.length === 0) {
        break;
      }

      const candidates = files.flatMap((f) => {
        const title = (getString(f.title) || getString(f.name) || "").trim();
        if (queryLower && !title.toLowerCase().includes(queryLower)) {
          return [];
        }
        return toCandidate(f, input.contentType);
      });
      await downloadUntilLimit({
        auth: input.auth,
        destDir: downloadsDir,
        candidates,
        limit: input.limit,
        out,
      });
      if (out.length >= input.limit) {
        return out;
      }

      const paging = isRecord(resp)
        ? isRecord(resp.paging)
          ? resp.paging
          : resp.pagination
        : null;
      const pages = Number(isRecord(paging) ? (paging.pages ?? paging.page_count) : undefined);
      if (Number.isFinite(pages) && page >= pages) {
        break;
      }
      page++;
    }
  }

  return out;
}

function passesFileContentTypeFilter(
  f: { mode?: string; mimetype?: string },
  contentType: ContentType,
): boolean {
  if (contentType === "any") {
    return true;
  }
  if (contentType === "file") {
    return true;
  }
  if (contentType === "snippet") {
    return f.mode === "snippet";
  }
  if (contentType === "image") {
    return String(f.mimetype ?? "")
      .toLowerCase()
      .startsWith("image/");
  }
  if (contentType === "text") {
    return String(f.mimetype ?? "") === "text/plain";
  }
  return true;
}
