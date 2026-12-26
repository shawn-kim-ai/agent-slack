import type { SlackApiClient, SlackAuth } from "./client.ts";
import { ensureDownloadsDir } from "../lib/tmp-paths.ts";
import { resolveChannelId } from "./channels.ts";
import type { DownloadResult } from "./files.ts";
import { DOWNLOAD_CONCURRENCY, createDownloader } from "./parallel-download.ts";
import { inferExt } from "./search-file-ext.ts";
import { dateToUnixSeconds, resolveUserId } from "./search-query.ts";
import { asArray, getNumber, getString, isRecord } from "../lib/object-type-guards.ts";

export type ContentType = "any" | "text" | "image" | "snippet" | "file";

type FoundFile = { title?: string; mimetype?: string; mode?: string; path: string };
type Candidate = Omit<FoundFile, "path"> & {
  id: string;
  url: string;
  name: string;
  size?: number;
};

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
  const candidates: Candidate[] = [];

  for (const f of matches) {
    const mode = getString(f.mode);
    const mimetype = getString(f.mimetype);
    if (!passesFileContentTypeFilter({ mode, mimetype }, input.contentType)) {
      continue;
    }
    const url = getString(f.url_private_download) ?? getString(f.url_private);
    if (!url) {
      continue;
    }
    const ext = inferExt({
      mimetype,
      filetype: getString(f.filetype),
      name: getString(f.name),
      title: getString(f.title),
    });
    const id = getString(f.id);
    if (!id) {
      continue;
    }
    const title = (getString(f.title) || getString(f.name) || "").trim() || undefined;
    const name = `${id}${ext ? `.${ext}` : ""}`;
    candidates.push({ id, url, name, size: getNumber(f.size), title, mimetype, mode });
  }

  const download = createDownloader(Math.min(candidates.length, input.limit || candidates.length));
  await downloadUntilLimit({ ...input, destDir: downloadsDir, candidates, out, download });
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
  const download = createDownloader(input.limit);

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

      const candidates: Candidate[] = [];
      for (const f of files) {
        const mode = getString(f.mode);
        const mimetype = getString(f.mimetype);
        if (!passesFileContentTypeFilter({ mode, mimetype }, input.contentType)) {
          continue;
        }

        const title = (getString(f.title) || getString(f.name) || "").trim();
        if (queryLower && !title.toLowerCase().includes(queryLower)) {
          continue;
        }

        const url = getString(f.url_private_download) ?? getString(f.url_private);
        if (!url) {
          continue;
        }

        const ext = inferExt({
          mimetype,
          filetype: getString(f.filetype),
          name: getString(f.name),
          title: getString(f.title),
        });
        const id = getString(f.id);
        if (!id) {
          continue;
        }
        const name = `${id}${ext ? `.${ext}` : ""}`;
        const size = getNumber(f.size);
        candidates.push({ id, url, name, size, title: title || undefined, mimetype, mode });
      }

      await downloadUntilLimit({ ...input, destDir: downloadsDir, candidates, out, download });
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

/** Download candidates in parallel until `out` holds `limit` files; a failure lets a later match in. */
async function downloadUntilLimit(input: {
  auth: SlackAuth;
  destDir: string;
  candidates: Candidate[];
  limit: number;
  out: FoundFile[];
  download: ReturnType<typeof createDownloader>;
}): Promise<void> {
  const { candidates, out, download } = input;
  // A non-numeric --limit reaches here as NaN and has always meant no limit.
  const limit = input.limit || Number.POSITIVE_INFINITY;
  const byId = new Map<string, Promise<DownloadResult>>();
  for (let next = 0; next < candidates.length && out.length < limit; ) {
    // Never more in flight than are still wanted, so no file is fetched that a serial loop would skip.
    const batch = candidates.slice(next, next + Math.min(DOWNLOAD_CONCURRENCY, limit - out.length));
    next += batch.length;
    const settled = await Promise.allSettled(
      batch.map((c) => {
        // A repeated id shares one path, so its downloads run one after the other.
        const run = Promise.resolve(byId.get(c.id)).then(() =>
          download(
            { auth: input.auth, url: c.url, destDir: input.destDir, preferredName: c.name },
            c.size,
          ),
        );
        byId.set(c.id, run);
        return run;
      }),
    );
    for (const [i, outcome] of settled.entries()) {
      // Thrown only now, so nothing is still writing when the error is reported.
      if (outcome.status === "rejected") {
        throw outcome.reason;
      }
      const { id, title, mimetype, mode } = batch[i]!;
      if (outcome.value.ok) {
        out.push({ title, mimetype, mode, path: outcome.value.path });
      } else {
        console.warn(`Warning: skipping file ${id}: ${outcome.value.error}`);
      }
    }
  }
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
