import { join } from "node:path";
import { getAppDir } from "../lib/app-dir.ts";
import { readJsonFile, writeJsonFile } from "../lib/fs.ts";
import { getString, isRecord } from "../lib/object-type-guards.ts";
import type { SlackApiClient } from "./client.ts";
import { hashWorkspaceUrl } from "./user-cache.ts";

// Remembers name -> ID between runs. An entry is only a hint: verify it with Slack before use.
const CACHE_VERSION = 1;
const MAX_ENTRIES = 200;
// These say nothing about the entry, so they must not turn into a full scan.
const TRANSIENT_ERRORS = new Set([
  "ratelimited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);

type NameKind = "users" | "channels";
/** `pages` is how many list calls the scan needed to find the name. */
export type NameEntry = { id: string; pages: number };
type NameCacheFile = { version: number } & Record<NameKind, Record<string, NameEntry>>;

export async function recallNames(
  client: SlackApiClient,
  kind: NameKind,
): Promise<Map<string, NameEntry>> {
  const path = cachePath(client);
  return new Map(path ? Object.entries((await load(path))[kind]) : []);
}

/** `null` forgets a name. Best effort: a lost or failed write only costs a later scan. */
export async function rememberNames(
  client: SlackApiClient,
  { kind, changes }: { kind: NameKind; changes: Map<string, NameEntry | null> },
): Promise<void> {
  const path = cachePath(client);
  if (!path || changes.size === 0) {
    return;
  }
  const file = await load(path);
  const entries = new Map(Object.entries(file[kind]));
  for (const [name, entry] of changes) {
    entries.delete(name);
    if (entry) {
      entries.set(name, entry);
    }
  }
  file[kind] = Object.fromEntries([...entries].slice(-MAX_ENTRIES));
  try {
    await writeJsonFile(path, file);
  } catch {
    // Cache writes are best effort.
  }
}

/** True only if `id` is still the live user or channel with this name. */
export async function isStillNamed(
  client: SlackApiClient,
  input: { kind: NameKind; id: string; name: string },
): Promise<boolean> {
  const { kind, id, name } = input;
  let resp: Record<string, unknown>;
  try {
    resp =
      kind === "users"
        ? await client.api("users.info", { user: id })
        : await client.api("conversations.info", { channel: id });
  } catch (err: unknown) {
    const data = isRecord(err) && isRecord(err.data) ? err.data : null;
    const code = data ? getString(data.error) : undefined;
    if (code && !TRANSIENT_ERRORS.has(code)) {
      return false;
    }
    throw err;
  }
  const found = kind === "users" ? resp.user : resp.channel;
  if (!isRecord(found) || getString(found.id) !== id) {
    return false;
  }
  return kind === "users"
    ? !found.deleted && getString(found.name)?.toLowerCase() === name
    : !found.is_archived && getString(found.name) === name;
}

function cachePath(client: SlackApiClient): string | undefined {
  const key = hashWorkspaceUrl(client.workspaceUrl ?? "");
  return key === "unknown" ? undefined : join(getAppDir(), `names-cache-${key}.json`);
}

async function load(path: string): Promise<NameCacheFile> {
  let file: unknown;
  try {
    file = await readJsonFile(path);
  } catch {
    // Unreadable cache: resolve from Slack.
  }
  const valid = isRecord(file) && file.version === CACHE_VERSION ? file : {};
  return {
    version: CACHE_VERSION,
    users: toEntries(valid.users),
    channels: toEntries(valid.channels),
  };
}

function toEntries(raw: unknown): Record<string, NameEntry> {
  const entries: [string, NameEntry][] = [];
  for (const [name, entry] of Object.entries(isRecord(raw) ? raw : {})) {
    if (isRecord(entry) && getString(entry.id) && typeof entry.pages === "number") {
      entries.push([name, { id: getString(entry.id)!, pages: entry.pages }]);
    }
  }
  return Object.fromEntries(entries);
}
