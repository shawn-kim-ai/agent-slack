import type { SlackApiClient } from "./client.ts";
import { asArray, getString, isRecord } from "../lib/object-type-guards.ts";
import { isStillNamed, recallNames, rememberNames, type NameEntry } from "./name-cache.ts";
import { isUserId } from "./user-id.ts";

export type CompactSlackUser = {
  id: string;
  name?: string; // handle
  real_name?: string;
  display_name?: string;
  email?: string;
  title?: string;
  tz?: string;
  is_bot?: boolean;
  deleted?: boolean;
  dm_id?: string;
  status_text?: string;
  status_emoji?: string;
  status_expiration?: number;
};

export async function listUsers(
  client: SlackApiClient,
  options?: {
    limit?: number;
    cursor?: string;
    includeBots?: boolean;
  },
): Promise<{ users: CompactSlackUser[]; next_cursor?: string }> {
  const limit = Math.min(Math.max(options?.limit ?? 200, 1), 1000);
  const includeBots = options?.includeBots ?? false;

  let next_cursor: string | undefined;
  const [out, dmMap] = await Promise.all([
    (async () => {
      const users: CompactSlackUser[] = [];
      let cursor = options?.cursor;
      let pageSize = Math.min(200, limit);
      let botPages = 0;
      while (users.length < limit) {
        const resp = await client.api("users.list", { limit: pageSize, cursor });
        const members = asArray(resp.members).filter(isRecord);
        const eligible = members.filter((m) => getString(m.id) && (includeBots || !m.is_bot));
        const remaining = limit - users.length;
        // A server that ignores `limit` cannot be re-read shorter; the size check also ends the loop.
        if (eligible.length > remaining && members.length <= pageSize) {
          // next_cursor must point right after the last user we keep, so re-read exactly that far.
          pageSize = members.indexOf(eligible[remaining - 1]!) + 1;
          continue;
        }
        users.push(...eligible.slice(0, remaining).map(toCompactUser));
        const meta = isRecord(resp.response_metadata) ? resp.response_metadata : null;
        next_cursor = (meta ? getString(meta.next_cursor) : undefined) || undefined;
        if (!next_cursor) {
          break;
        }
        cursor = next_cursor;
        // Three pages of only bots mean a long run: stop shrinking, or it costs a call per bot.
        botPages = eligible.length === 0 ? botPages + 1 : 0;
        pageSize = botPages >= 3 ? 200 : Math.min(200, limit - users.length);
      }
      return users;
    })(),
    fetchDmMap(client),
  ]);

  for (const u of out) {
    const dmId = dmMap.get(u.id);
    if (dmId) {
      u.dm_id = dmId;
    }
  }

  return { users: out, next_cursor };
}

export async function getUser(client: SlackApiClient, input: string): Promise<CompactSlackUser> {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("User is empty");
  }

  const userId = await resolveUserId(client, trimmed);
  if (!userId) {
    throw new Error(`Could not resolve user: ${input}`);
  }

  const resp = await client.api("users.info", { user: userId });
  const u = isRecord(resp.user) ? resp.user : null;
  if (!u || !getString(u.id)) {
    throw new Error("users.info returned no user");
  }
  return toCompactUser(u);
}

export async function resolveUserId(client: SlackApiClient, input: string): Promise<string | null> {
  const [userId] = await resolveUserIds(client, [input]);
  return userId ?? null;
}

/** Resolve many users with at most one users.list scan. Results follow input order. */
export async function resolveUserIds(
  client: SlackApiClient,
  inputs: string[],
): Promise<(string | null)[]> {
  const ids: (string | null)[] = inputs.map(() => null);
  const pending = new Map<number, (m: Record<string, unknown>) => boolean>();
  const handles = new Map<number, string>(); // emails are never remembered

  for (const [index, input] of inputs.entries()) {
    const trimmed = input.trim();
    if (isUserId(trimmed)) {
      ids[index] = trimmed;
      continue;
    }

    const looksLikeEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed) && !trimmed.startsWith("@");
    if (looksLikeEmail) {
      try {
        const byEmail = await client.api("users.lookupByEmail", { email: trimmed });
        const user = isRecord(byEmail.user) ? byEmail.user : null;
        const userId = user ? getString(user.id) : undefined;
        if (userId) {
          ids[index] = userId;
          continue;
        }
      } catch {
        // Fallback to users.list scan below.
      }
    }

    const handle = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
    if (!handle) {
      continue;
    }

    const handleLower = handle.toLowerCase();
    if (!looksLikeEmail) {
      handles.set(index, handleLower);
    }
    pending.set(index, (m) => {
      if (getString(m.name)?.toLowerCase() === handleLower) {
        return true;
      }
      if (looksLikeEmail) {
        const profile = isRecord(m.profile) ? m.profile : null;
        const email = profile ? getString(profile.email) : undefined;
        return Boolean(email) && email?.toLowerCase() === trimmed.toLowerCase();
      }
      return false;
    });
  }

  const changes = new Map<string, NameEntry | null>();
  await resolveRemembered(client, { ids, pending, handles, changes });

  let cursor: string | undefined;
  let pages = 0;
  while (pending.size > 0) {
    const resp = await client.api("users.list", { limit: 200, cursor });
    pages++;
    const members = asArray(resp.members).filter(isRecord);
    for (const [index, matches] of pending) {
      const found = members.find(matches);
      const id = found ? getString(found.id) : undefined;
      if (id) {
        ids[index] = id;
        pending.delete(index);
        const handle = handles.get(index);
        if (handle && !found!.deleted) {
          changes.set(handle, { id, pages });
        }
      }
    }
    const meta = isRecord(resp.response_metadata) ? resp.response_metadata : null;
    cursor = meta ? getString(meta.next_cursor) : undefined;
    if (!cursor) {
      break;
    }
  }
  await rememberNames(client, { kind: "users", changes });
  return ids;
}

/** Fill `ids` from remembered handles that Slack confirms. The rest stay pending. */
async function resolveRemembered(
  client: SlackApiClient,
  state: {
    ids: (string | null)[];
    pending: Map<number, unknown>;
    handles: Map<number, string>;
    changes: Map<string, NameEntry | null>;
  },
): Promise<void> {
  const { ids, pending, handles, changes } = state;
  // One unknown name forces the scan, which then answers every name at no extra cost.
  if (pending.size === 0 || pending.size !== handles.size) {
    return;
  }
  const remembered = await recallNames(client, "users");
  const known = [...handles].flatMap(([index, name]) => {
    const entry = remembered.get(name);
    return entry ? [{ index, name, ...entry }] : [];
  });
  // Never spend more calls checking than the scan needed.
  if (known.length !== pending.size || known.length > Math.max(...known.map((k) => k.pages))) {
    return;
  }
  await Promise.all(
    known.map(async ({ index, name, id }) => {
      if (await isStillNamed(client, { kind: "users", id, name })) {
        ids[index] = id;
        pending.delete(index);
      } else {
        changes.set(name, null);
      }
    }),
  );
}

async function fetchDmMap(client: SlackApiClient): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  let cursor: string | undefined;
  for (;;) {
    const resp = await client.api("conversations.list", {
      types: "im",
      limit: 200,
      cursor,
    });
    const channels = asArray(resp.channels).filter(isRecord);
    for (const ch of channels) {
      const id = getString(ch.id);
      const user = getString(ch.user);
      if (id && user) {
        map.set(user, id);
      }
    }
    const meta = isRecord(resp.response_metadata) ? resp.response_metadata : null;
    const next = meta ? getString(meta.next_cursor) : undefined;
    if (!next) {
      break;
    }
    cursor = next;
  }
  return map;
}

export async function getDmChannelForUsers(
  client: SlackApiClient,
  inputs: string[],
): Promise<{ user_ids: string[]; dm_channel_id: string; channel_type: "dm" | "group_dm" }> {
  if (!inputs || inputs.length === 0) {
    throw new Error("At least one user is required");
  }

  if (inputs.length > 8) {
    throw new Error("Slack supports a maximum of 8 users in a group DM");
  }

  const wanted = inputs.filter((input) => input.trim());
  const userIds = (await resolveUserIds(client, wanted)).map((userId, index) => {
    if (!userId) {
      throw new Error(`Could not resolve user: ${wanted[index]}`);
    }
    return userId;
  });

  if (userIds.length === 0) {
    throw new Error("No valid users provided");
  }

  const resp = await client.api("conversations.open", { users: userIds.join(",") });
  const channel = isRecord(resp.channel) ? resp.channel : null;
  const channelId = channel ? getString(channel.id) : null;

  if (!channelId) {
    throw new Error("conversations.open returned no channel");
  }

  const channelType = channelId.startsWith("D") ? "dm" : "group_dm";

  return {
    user_ids: userIds,
    dm_channel_id: channelId,
    channel_type: channelType,
  };
}

export function toCompactUser(u: Record<string, unknown>): CompactSlackUser {
  const profile = isRecord(u.profile) ? u.profile : {};
  return {
    id: getString(u.id) ?? "",
    name: getString(u.name) ?? undefined,
    real_name: getString(u.real_name) ?? getString(profile.real_name) ?? undefined,
    display_name: getString(profile.display_name) ?? undefined,
    email: getString(profile.email) ?? undefined,
    title: getString(profile.title) ?? undefined,
    tz: getString(u.tz) ?? undefined,
    is_bot: typeof u.is_bot === "boolean" ? u.is_bot : undefined,
    deleted: typeof u.deleted === "boolean" ? u.deleted : undefined,
    status_text: getString(profile.status_text) ?? undefined,
    status_emoji: getString(profile.status_emoji) ?? undefined,
    status_expiration:
      typeof profile.status_expiration === "number" ? profile.status_expiration : undefined,
  };
}
