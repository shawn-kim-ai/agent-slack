import { mapLimit } from "../lib/map-limit.ts";
import type { SlackApiClient, SlackAuth } from "./client.ts";
import type { CompactSlackMessage, SlackFileSummary, SlackMessageSummary } from "./messages.ts";
import { fetchMessage, toCompactMessage } from "./messages.ts";
import { createHistoryPager } from "./history-pages.ts";
import { resolveChannelId } from "./channels.ts";
import { enrichFiles } from "./message-api-parsing.ts";
import { ensureDownloadsDir } from "../lib/tmp-paths.ts";
import { tryDownloadSlackFile, writeDownloadErrorFile } from "./files.ts";
import type { ListedFile } from "./message-compact.ts";
import { renderSlackMessageContent } from "./render.ts";
import { parseSlackMessageUrl } from "./url.ts";
import { inferExt } from "./search-file-ext.ts";
import { dateToUnixSeconds, resolveUserId } from "./search-query.ts";
import { asArray, getNumber, getString, isRecord } from "../lib/object-type-guards.ts";
import { slackMrkdwnToMarkdown } from "./mrkdwn.ts";
import { collectReferencedUserIds, resolveUsersById, toReferencedUsers } from "./user-cache.ts";
import type { CompactSlackUser } from "./users.ts";

// Up to this many matches are fetched 5 at a time. The rest go one by one, to not outrun a quota.
const OVERLAPPED_MATCHES = 40;

export type ContentType = "any" | "text" | "image" | "snippet" | "file";
export type SearchMessageResult = {
  messages: SearchCompactMessage[];
  referenced_users?: Record<string, CompactSlackUser>;
};

export async function searchMessagesViaSearchApi(
  client: SlackApiClient,
  input: {
    auth: SlackAuth;
    workspace_url?: string;
    slack_query: string;
    limit: number;
    maxContentChars: number;
    contentType: ContentType;
    download: boolean;
    rawMatches: Record<string, unknown>[];
    fast?: boolean;
    resolveUsers?: boolean;
    refreshUsers?: boolean;
  },
): Promise<SearchMessageResult> {
  const matches = input.rawMatches;
  if (matches.length === 0) {
    return { messages: [] };
  }

  const messageRefs: {
    channel_id: string;
    message_ts: string;
    permalink?: string;
    match: Record<string, unknown>;
  }[] = [];
  for (const m of matches) {
    const ts = getString(m.ts)?.trim() ?? "";
    if (!ts) {
      continue;
    }
    const channelValue = isRecord(m.channel) ? m.channel : null;
    const channelId =
      channelValue && getString(channelValue.id)
        ? getString(channelValue.id)!
        : channelValue && getString(channelValue.name)
          ? await resolveChannelId(client, `#${getString(channelValue.name)}`)
          : "";
    if (!channelId) {
      continue;
    }
    messageRefs.push({
      channel_id: channelId,
      message_ts: ts,
      permalink: getString(m.permalink),
      match: m,
    });
    if (messageRefs.length >= input.limit) {
      break;
    }
  }

  const downloadedPaths: Record<string, ListedFile> = {};
  const downloadsDir = input.download ? await ensureDownloadsDir() : null;
  const urlFiles = new Map<string, SlackFileSummary>();
  const resolvedMessages: SlackMessageSummary[] = [];
  const out: SearchCompactMessage[] = [];

  const hydrate = async (ref: (typeof messageRefs)[number], api: SlackApiClient) => {
    const match = input.fast ? summaryFromMatch(ref.channel_id, ref.match) : null;
    if (match) {
      if (match.files) {
        match.files = await enrichFiles(api, match.files, input);
      }
      return match;
    }
    const parsed =
      ref.permalink && typeof ref.permalink === "string"
        ? (() => {
            try {
              return parseSlackMessageUrl(ref.permalink);
            } catch {
              return null;
            }
          })()
        : null;

    return fetchMessage(api, {
      download: input.download,
      ref: {
        workspace_url: parsed?.workspace_url ?? input.workspace_url ?? "",
        channel_id: ref.channel_id,
        message_ts: ref.message_ts,
        thread_ts_hint: parsed?.thread_ts_hint,
        raw: parsed?.raw ?? ref.permalink ?? `${ref.channel_id}:${ref.message_ts}`,
      },
    });
  };
  // Overlapped fetches first. Whatever a rate limit rejects is left to the loop below, which works
  // one message at a time, downloads in between.
  let skipped = 0;
  let firstError: unknown;
  let limited = false;
  let callMs = 0;
  const started = Date.now();
  const first = await mapLimit(messageRefs.slice(0, OVERLAPPED_MATCHES), 5, async (ref) => {
    if (limited) {
      return undefined;
    }
    let rejected = false;
    let infoRejected = false;
    let ms = 0;
    const timed = async (method: string, params: Record<string, unknown>) => {
      const sent = Date.now();
      try {
        return await client.api(method, params);
      } catch (error) {
        if (isSlackRateLimitError(error)) {
          infoRejected ||= method === "files.info";
          rejected ||= method !== "files.info";
        }
        throw error;
      } finally {
        ms += Date.now() - sent;
      }
    };
    const full = await hydrate(ref, { api: timed } as unknown as SlackApiClient).catch(
      (error: unknown) => {
        if (!rejected) {
          skipped++;
          firstError ??= error;
        }
        return null;
      },
    );
    // A rejected files.info only matters if it left a file without its download URL.
    if (rejected || (infoRejected && full?.files?.some((f) => !f.url_private_download))) {
      limited = true;
      return undefined;
    }
    callMs += ms;
    return full;
  });
  // A quota refills with time: after a rejection, first wait out the time that overlapping saved.
  let savedMs = callMs - (Date.now() - started);
  const catchUp = async () => {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, savedMs)));
    savedMs = 0;
  };

  for (const [i, ref] of messageRefs.entries()) {
    let full = first[i];
    if (full === undefined) {
      if (limited) {
        await catchUp();
      }
      full = await hydrate(ref, client)
        .catch(async (error: unknown) => {
          if (!isSlackRateLimitError(error) || savedMs <= 0) {
            throw error;
          }
          await catchUp();
          return hydrate(ref, client);
        })
        .catch((error: unknown) => {
          skipped++;
          firstError ??= error;
          return null;
        });
    }
    if (!full) {
      continue;
    }

    const shown = await downloadIfShown({
      auth: input.auth,
      downloadsDir,
      message: full,
      contentType: input.contentType,
      urlFiles,
      downloadedPaths,
    });
    if (!shown) {
      continue;
    }

    const compact = toCompactMessage(full, {
      maxBodyChars: input.maxContentChars,
      downloadedPaths,
    });
    resolvedMessages.push(full);
    out.push(toSearchCompactMessage(compact, ref.permalink));
    if (out.length >= input.limit) {
      break;
    }
  }

  if (skipped > 0) {
    const detail = firstError instanceof Error ? firstError.message : String(firstError);
    console.warn(
      `Warning: skipped ${skipped} of ${messageRefs.length} messages that could not be fetched; results may be incomplete: ${detail}`,
    );
  }

  const referencedUserIds = collectReferencedUserIds(resolvedMessages, {
    includeReactions: false,
  });
  const shouldResolveUsers = input.resolveUsers || input.refreshUsers;
  const usersById = shouldResolveUsers
    ? await resolveUsersById({
        client,
        workspaceUrl: input.workspace_url ?? "",
        userIds: referencedUserIds,
        forceRefresh: Boolean(input.refreshUsers),
      })
    : new Map();
  return {
    messages: out,
    referenced_users: toReferencedUsers(referencedUserIds, usersById),
  };
}

export async function searchMessagesInChannelsFallback(
  client: SlackApiClient,
  input: {
    auth: SlackAuth;
    workspace_url?: string;
    query: string;
    channels: string[];
    user?: string;
    after?: string;
    before?: string;
    limit: number;
    maxContentChars: number;
    contentType: ContentType;
    download: boolean;
    resolveUsers?: boolean;
    refreshUsers?: boolean;
  },
): Promise<SearchMessageResult> {
  const channelIds = await Promise.all(input.channels.map((c) => resolveChannelId(client, c)));
  const queryLower = input.query.trim().toLowerCase();

  const userId = input.user ? await resolveUserId(client, input.user) : undefined;

  const afterSec = input.after ? dateToUnixSeconds(input.after, "start") : null;
  const beforeSec = input.before ? dateToUnixSeconds(input.before, "end") : null;

  const downloadsDir = input.download ? await ensureDownloadsDir() : null;
  const downloadedPaths: Record<string, ListedFile> = {};
  const urlFiles = new Map<string, SlackFileSummary>();
  const matchedSummaries: SlackMessageSummary[] = [];

  const results: SearchCompactMessage[] = [];
  let fetchedAnyPage = false;

  const historyPage = createHistoryPager(client);

  channelLoop: for (const channelId of channelIds) {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    // Pages are newest-first, so --before must not download all newer history. The date checks below still decide.
    let latest = beforeSec === null ? undefined : `${beforeSec + 1}.000000`;
    for (let page = 0; ; ) {
      let resp: Record<string, unknown>;
      try {
        resp = await historyPage({ channel: channelId, limit: 200, cursor, latest }, page);
      } catch (error) {
        if (latest && String(error).includes("invalid_ts_latest")) {
          latest = undefined;
          continue;
        }
        if (!fetchedAnyPage || !isSlackRateLimitError(error)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(
          `Warning: Slack rate limit reached while paging channel history; results may be incomplete: ${detail}`,
        );
        break channelLoop;
      }
      fetchedAnyPage = true;
      page++;
      const messages = isRecord(resp) ? asArray(resp.messages).filter(isRecord) : [];
      const responseMetadata = isRecord(resp.response_metadata) ? resp.response_metadata : null;
      const nextCursor = responseMetadata
        ? getString(responseMetadata.next_cursor)?.trim() || undefined
        : undefined;

      let reachedAfterBoundary = false;
      for (const m of messages) {
        const summary = messageSummaryFromApiMessage(channelId, m);

        const tsNum = Number.parseFloat(summary.ts);
        if (Number.isFinite(tsNum)) {
          if (beforeSec !== null && tsNum > beforeSec) {
            continue;
          }
          if (afterSec !== null && tsNum < afterSec) {
            reachedAfterBoundary = true;
            break;
          }
        }

        if (userId && summary.user !== userId) {
          continue;
        }

        const content = renderSlackMessageContent(summary);
        if (queryLower && !content.toLowerCase().includes(queryLower)) {
          continue;
        }

        const shown = await downloadIfShown({
          auth: input.auth,
          downloadsDir,
          message: summary,
          contentType: input.contentType,
          urlFiles,
          downloadedPaths,
        });
        if (!shown) {
          continue;
        }

        const compact = toCompactMessage(summary, {
          maxBodyChars: input.maxContentChars,
          downloadedPaths,
        });
        matchedSummaries.push(summary);
        results.push(toSearchCompactMessage(compact));
        if (results.length >= input.limit) {
          break channelLoop;
        }
      }

      if (reachedAfterBoundary || !nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  }

  const referencedUserIds = collectReferencedUserIds(matchedSummaries, {
    includeReactions: false,
  });
  const shouldResolveUsers = input.resolveUsers || input.refreshUsers;
  const usersById = shouldResolveUsers
    ? await resolveUsersById({
        client,
        workspaceUrl: input.workspace_url ?? "",
        userIds: referencedUserIds,
        forceRefresh: Boolean(input.refreshUsers),
      })
    : new Map();
  return {
    messages: results,
    referenced_users: toReferencedUsers(referencedUserIds, usersById),
  };
}

function isSlackRateLimitError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  if (error.code === "slack_webapi_rate_limited_error") {
    return true;
  }
  return (
    error instanceof Error &&
    (error.message.includes("was rate limited") || error.message.includes("Slack HTTP 429"))
  );
}

export function passesContentTypeFilter(
  m: Pick<CompactSlackMessage, "files">,
  contentType: ContentType,
): boolean {
  if (contentType === "any") {
    return true;
  }
  const hasFiles = Boolean(m.files && m.files.length > 0);
  if (contentType === "text") {
    return !hasFiles;
  }
  if (!hasFiles) {
    return false;
  }

  if (contentType === "file") {
    return true;
  }
  if (contentType === "snippet") {
    return (m.files ?? []).some((f) => f.mode === "snippet");
  }
  if (contentType === "image") {
    return (m.files ?? []).some((f) => String(f.mimetype ?? "").startsWith("image/"));
  }
  return true;
}

export type SearchCompactMessage = Omit<CompactSlackMessage, "thread_ts"> & {
  permalink?: string;
};

function toSearchCompactMessage(m: CompactSlackMessage, permalink?: string): SearchCompactMessage {
  const { thread_ts: _threadTs, ...rest } = m;
  return permalink ? { ...rest, permalink } : rest;
}

// Downloads only for a message that will be shown, and returns whether it will be.
async function downloadIfShown(input: {
  auth: SlackAuth;
  downloadsDir: string | null;
  message: SlackMessageSummary;
  contentType: ContentType;
  urlFiles: Map<string, SlackFileSummary>;
  downloadedPaths: Record<string, ListedFile>;
}): Promise<boolean> {
  const files = input.message.files ?? [];
  for (const f of files) {
    if (!input.urlFiles.has(f.id) && (f.url_private_download || f.url_private)) {
      input.urlFiles.set(f.id, f);
    }
  }
  // A file is listed once any message so far had its URL, even a message we did not show.
  const listed = files.filter((f) => input.urlFiles.has(f.id));
  if (!passesContentTypeFilter({ files: listed }, input.contentType)) {
    return false;
  }
  for (const { id } of listed) {
    if (input.downloadedPaths[id]) {
      continue;
    }
    if (!input.downloadsDir) {
      input.downloadedPaths[id] = { ok: true };
      continue;
    }
    const f = input.urlFiles.get(id)!;
    const url = (f.url_private_download || f.url_private)!;
    const ext = inferExt(f);
    const result = await tryDownloadSlackFile({
      auth: input.auth,
      url,
      destDir: input.downloadsDir,
      preferredName: `${f.id}${ext ? `.${ext}` : ""}`,
    });
    if (!result.ok) {
      input.downloadedPaths[f.id] = {
        ...result,
        path: await writeDownloadErrorFile({
          destDir: input.downloadsDir,
          fileId: f.id,
          error: result.error,
        }),
      };
      console.warn(`Warning: file ${f.id}: ${result.error}`);
    } else {
      input.downloadedPaths[f.id] = result;
    }
  }
  return true;
}

// A match may carry another `text` than its message, so use it only when `text` cannot show.
function summaryFromMatch(
  channelId: string,
  match: Record<string, unknown>,
): SlackMessageSummary | null {
  const summary = messageSummaryFromApiMessage(channelId, match);
  const blank = { ...summary, text: "", markdown: "" };
  const content = renderSlackMessageContent(blank);
  if (!content || renderSlackMessageContent({ ...blank, text: "\0" }) !== content) {
    return null;
  }
  // referenced_users also reads mentions from `text`.
  const mentioned = collectReferencedUserIds([summary]).length;
  return mentioned === collectReferencedUserIds([blank]).length ? summary : null;
}

function messageSummaryFromApiMessage(
  channelId: string,
  msg: Record<string, unknown>,
): SlackMessageSummary {
  const text = getString(msg.text) ?? "";
  const files = asArray(msg.files)
    .map((f) => toSlackFileSummary(f))
    .filter((f): f is SlackFileSummary => f !== null);

  return {
    channel_id: channelId,
    ts: getString(msg.ts) ?? "",
    thread_ts: getString(msg.thread_ts),
    reply_count: getNumber(msg.reply_count),
    user: getString(msg.user),
    bot_id: getString(msg.bot_id),
    text,
    markdown: slackMrkdwnToMarkdown(text),
    blocks: Array.isArray(msg.blocks) ? (msg.blocks as unknown[]) : undefined,
    attachments: Array.isArray(msg.attachments) ? (msg.attachments as unknown[]) : undefined,
    files: files.length > 0 ? files : undefined,
    reactions: Array.isArray(msg.reactions) ? (msg.reactions as unknown[]) : undefined,
  };
}

function toSlackFileSummary(value: unknown): SlackFileSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = getString(value.id);
  if (!id) {
    return null;
  }
  return {
    id,
    name: getString(value.name),
    title: getString(value.title),
    mimetype: getString(value.mimetype),
    filetype: getString(value.filetype),
    mode: getString(value.mode),
    permalink: getString(value.permalink),
    url_private: getString(value.url_private),
    url_private_download: getString(value.url_private_download),
    size: getNumber(value.size),
  };
}
