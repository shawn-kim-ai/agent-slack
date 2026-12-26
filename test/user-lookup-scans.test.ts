import { describe, expect, test } from "bun:test";
import { getDmChannelForUsers, listUsers } from "../src/slack/users.ts";

type Params = { limit?: number; cursor?: string };

// Users 0..n-1, with cursors that are plain offsets. Ids in `bots` are bots.
function fakeSlack(total: number, isBot: (i: number) => boolean = () => false) {
  const calls: string[] = [];
  const user = (i: number) => ({ id: `U${i}`, name: `user${i}`, is_bot: isBot(i) });
  const api = async (method: string, params: Params & Record<string, unknown> = {}) => {
    calls.push(method);
    if (method === "conversations.open") {
      return { channel: { id: "G1" } };
    }
    const start = Number(params.cursor ?? 0);
    const end = Math.min(start + params.limit!, total);
    const page = Array.from({ length: end - start }, (_, k) => start + k);
    const response_metadata = { next_cursor: end < total ? String(end) : "" };
    return method === "users.list"
      ? { members: page.map(user), response_metadata }
      : { channels: page.map((i) => ({ id: `D${i}`, user: `U${i}` })), response_metadata };
  };
  return { client: { api } as never, calls };
}

describe("user lookup scans", () => {
  test("resolves every handle in one scan, in input order, and stops when all are found", async () => {
    const { client, calls } = fakeSlack(5000);
    const result = await getDmChannelForUsers(client, ["@user1500", " ", "@USER2", "@user1500"]);
    expect(result.user_ids).toEqual(["U1500", "U2", "U1500"]);
    expect(calls).toEqual(["users.list", "users.list", "conversations.open"]);
  });

  test("reports the first unknown handle in input order", async () => {
    const { client, calls } = fakeSlack(10);
    await expect(getDmChannelForUsers(client, ["@user1", "@nope", "@gone"])).rejects.toThrow(
      "Could not resolve user: @nope",
    );
    expect(calls).toEqual(["users.list"]);
  });

  test("falls back to pages of 200 when Slack rejects a large page", async () => {
    const limits: number[] = [];
    const client = {
      api: async (method: string, params: Params) => {
        if (method === "conversations.open") {
          return { channel: { id: "D1" } };
        }
        limits.push(params.limit!);
        if (params.limit! > 200) {
          throw new Error("limit_required");
        }
        return { members: [{ id: "U1", name: "alice" }] };
      },
    };
    await getDmChannelForUsers(client as never, ["alice"]);
    expect(limits).toEqual([999, 200]);
  });

  test("user list crosses a long run of bots without shrinking the page", async () => {
    const { client, calls } = fakeSlack(1000, (i) => i >= 199 && i < 699);
    const first = await listUsers(client, { limit: 200 });
    expect(calls.filter((m) => m === "users.list").length).toBeLessThanOrEqual(5);
    expect(first.users).toHaveLength(200);
    const second = await listUsers(client, { limit: 200, cursor: first.next_cursor });
    expect(second.users[0]!.id).toBe(`U${Number(first.users.at(-1)!.id.slice(1)) + 1}`);
  });

  test("user list returns no next_cursor after the last page", async () => {
    const { client } = fakeSlack(300);
    const result = await listUsers(client, { limit: 1000 });
    expect(result.users).toHaveLength(300);
    expect(result.next_cursor).toBeUndefined();
  });

  test("user list stops reading DMs once every listed user has one", async () => {
    const { client, calls } = fakeSlack(5000);
    const result = await listUsers(client, { limit: 5 });
    expect(result.users.map((u) => u.dm_id)).toEqual(["D0", "D1", "D2", "D3", "D4"]);
    expect(calls.filter((m) => m === "conversations.list")).toHaveLength(1);
  });
});
