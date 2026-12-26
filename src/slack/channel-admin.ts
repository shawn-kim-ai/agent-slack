import type { SlackApiClient } from "./client.ts";
import { asArray, getString, isRecord } from "../lib/object-type-guards.ts";

export async function createChannel(
  client: SlackApiClient,
  input: { name: string; isPrivate?: boolean },
): Promise<{ channel: { id: string; name: string; is_private: boolean } }> {
  const name = input.name.trim();
  if (!name) {
    throw new Error("Channel name is empty");
  }

  const resp = await client.api("conversations.create", {
    name,
    is_private: Boolean(input.isPrivate),
  });
  const channel = isRecord(resp.channel) ? resp.channel : null;
  const id = channel ? getString(channel.id) : undefined;
  const channelName = channel ? getString(channel.name) : undefined;
  const isPrivate =
    channel && typeof channel.is_private === "boolean"
      ? channel.is_private
      : Boolean(input.isPrivate);

  if (!id || !channelName) {
    throw new Error("conversations.create returned no channel");
  }

  return {
    channel: {
      id,
      name: channelName,
      is_private: isPrivate,
    },
  };
}

// https://docs.slack.dev/reference/methods/conversations.invite
const MAX_INVITE_USERS = 1000;

// Errors after which the invite may have applied, or more calls make things worse.
const NO_RETRY_INVITE_ERRORS = new Set([
  "fatal_error",
  "internal_error",
  "ratelimited",
  "request_timeout",
  "service_unavailable",
]);

// True only if Slack answered and refused: without `force`, one refusal means nobody was added.
function isInviteRefusal(err: unknown): boolean {
  const data = isRecord(err) && isRecord(err.data) ? err.data : null;
  return data?.ok === false && !NO_RETRY_INVITE_ERRORS.has(String(data.error));
}

export async function inviteUsersToChannel(
  client: SlackApiClient,
  input: { channelId: string; userIds: string[] },
): Promise<{ invited_user_ids: string[]; already_in_channel_user_ids: string[] }> {
  const invitedUserIds: string[] = [];
  const alreadyInChannelUserIds: string[] = [];

  for (let start = 0; start < input.userIds.length; start += MAX_INVITE_USERS) {
    const chunk = input.userIds.slice(start, start + MAX_INVITE_USERS);

    // Two inputs can resolve to one ID; only the loop reports the second as already in channel.
    if (chunk.length > 1 && new Set(chunk).size === chunk.length) {
      try {
        await client.api("conversations.invite", {
          channel: input.channelId,
          users: chunk.join(","),
        });
        invitedUserIds.push(...chunk);
        continue;
      } catch (err: unknown) {
        if (!isInviteRefusal(err)) {
          throw err;
        }
      }
    }

    for (const userId of chunk) {
      try {
        await client.api("conversations.invite", {
          channel: input.channelId,
          users: userId,
        });
        invitedUserIds.push(userId);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("already_in_channel")) {
          alreadyInChannelUserIds.push(userId);
          continue;
        }
        throw err;
      }
    }
  }

  return {
    invited_user_ids: invitedUserIds,
    already_in_channel_user_ids: alreadyInChannelUserIds,
  };
}

export function parseInviteUsersCsv(input: string): string[] {
  return Array.from(
    new Set(
      asArray(input.split(","))
        .map((value) => String(value).trim())
        .filter(Boolean),
    ),
  );
}

export function splitEmailsFromInviteTargets(input: string[]): {
  emails: string[];
  non_email_targets: string[];
} {
  const emails: string[] = [];
  const nonEmailTargets: string[] = [];
  for (const target of input) {
    if (isLikelyEmail(target)) {
      emails.push(target);
      continue;
    }
    nonEmailTargets.push(target);
  }
  return {
    emails: Array.from(new Set(emails)),
    non_email_targets: nonEmailTargets,
  };
}

export async function inviteExternalUsersToChannel(
  client: SlackApiClient,
  input: { channelId: string; emails: string[]; externalLimited?: boolean },
): Promise<{ invited_emails: string[]; already_invited_emails: string[] }> {
  const invitedEmails: string[] = [];
  const alreadyInvitedEmails: string[] = [];

  for (const email of input.emails) {
    try {
      await client.api("conversations.inviteShared", {
        channel: input.channelId,
        emails: [email],
        external_limited: input.externalLimited ?? true,
      });
      invitedEmails.push(email);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("already_in_channel") || message.includes("already_invited")) {
        alreadyInvitedEmails.push(email);
        continue;
      }
      throw err;
    }
  }

  return {
    invited_emails: invitedEmails,
    already_invited_emails: alreadyInvitedEmails,
  };
}

function isLikelyEmail(input: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.trim());
}
