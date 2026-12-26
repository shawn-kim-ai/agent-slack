import { describe, expect, test } from "bun:test";
import {
  inviteUsersToChannel,
  parseInviteUsersCsv,
  splitEmailsFromInviteTargets,
} from "../src/slack/channel-admin.ts";
import type { SlackApiClient } from "../src/slack/client.ts";

describe("parseInviteUsersCsv", () => {
  test("splits comma-separated values, trims whitespace, and deduplicates", () => {
    const users = parseInviteUsersCsv(" U01AAAA , @alice, bob@example.com, @alice ,, ");
    expect(users).toEqual(["U01AAAA", "@alice", "bob@example.com"]);
  });

  test("returns empty array when input has no values", () => {
    expect(parseInviteUsersCsv(" , , ")).toEqual([]);
  });
});

describe("splitEmailsFromInviteTargets", () => {
  test("separates email targets from non-email targets", () => {
    const split = splitEmailsFromInviteTargets([
      "alice@example.com",
      "@alice",
      "U01AAAA",
      "bob@example.com",
    ]);
    expect(split.emails).toEqual(["alice@example.com", "bob@example.com"]);
    expect(split.non_email_targets).toEqual(["@alice", "U01AAAA"]);
  });

  test("deduplicates emails", () => {
    const split = splitEmailsFromInviteTargets(["alice@example.com", "alice@example.com"]);
    expect(split.emails).toEqual(["alice@example.com"]);
  });
});

describe("inviteUsersToChannel", () => {
  const refusal = (error: string) =>
    Object.assign(new Error(error), { data: { ok: false, error } });

  async function run(userIds: string[], fail: (users: string) => Error | undefined) {
    const calls: string[] = [];
    const client = {
      api: async (_method: string, params: { users: string }) => {
        calls.push(params.users);
        const error = fail(params.users);
        if (error) {
          throw error;
        }
        return { ok: true };
      },
    } as unknown as SlackApiClient;
    const result = await inviteUsersToChannel(client, { channelId: "C1", userIds }).catch(
      (error: Error) => error.message,
    );
    return { calls, result };
  }

  test("sends one call for several users", async () => {
    const { calls, result } = await run(["U1", "U2", "U3"], () => undefined);
    expect(calls).toEqual(["U1,U2,U3"]);
    expect(result).toEqual({
      invited_user_ids: ["U1", "U2", "U3"],
      already_in_channel_user_ids: [],
    });
  });

  test("falls back to one call per user when Slack refuses the batch", async () => {
    const { calls, result } = await run(["U1", "U2"], (users) =>
      users.includes("U2") ? refusal("already_in_channel") : undefined,
    );
    expect(calls).toEqual(["U1,U2", "U1", "U2"]);
    expect(result).toEqual({ invited_user_ids: ["U1"], already_in_channel_user_ids: ["U2"] });
  });

  test.each([
    new Error("Slack API call conversations.invite timed out after 20000ms."),
    refusal("ratelimited"),
    refusal("internal_error"),
  ])("does not resend after %p", async (error) => {
    const { calls, result } = await run(["U1", "U2"], () => error);
    expect(calls).toEqual(["U1,U2"]);
    expect(result).toBe(error.message);
  });

  test("keeps the per-user loop for one user or a repeated ID", async () => {
    expect((await run(["U1"], () => undefined)).calls).toEqual(["U1"]);
    expect((await run(["U1", "U1"], () => undefined)).calls).toEqual(["U1", "U1"]);
  });

  test("splits more than 1000 users into chunks", async () => {
    const userIds = Array.from({ length: 2001 }, (_, i) => `U${i}`);
    const { calls } = await run(userIds, () => undefined);
    expect(calls.map((users) => users.split(",").length)).toEqual([1000, 1000, 1]);
  });
});
