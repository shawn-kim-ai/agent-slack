import { describe, expect, test } from "bun:test";
import { searchSlack, type SearchKind } from "../src/slack/search.ts";

async function search(options: {
  kind: SearchKind;
  channels: string[];
  user?: string;
  after?: string;
}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    api: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "search.messages") {
        return { messages: { matches: [{ channel: { id: "C12345678" } }] } };
      }
      if (method === "users.list") {
        return { members: [{ id: "U11111111", name: "alice" }] };
      }
      return {};
    },
  };
  await searchSlack({
    client: client as never,
    auth: { auth_type: "standard", token: "x" },
    options: { query: "", ...options },
  });
  return calls;
}

const methods = (calls: { method: string }[]) => calls.map((c) => c.method);

describe("channel search lookups", () => {
  test("IDs need no lookup", async () => {
    const calls = await search({
      kind: "all",
      channels: ["C12345678"],
      user: "U11111111",
    });
    expect(methods(calls)).toEqual(["conversations.history", "files.list"]);
  });

  test("search all resolves each name once and gives both searches the IDs", async () => {
    const calls = await search({
      kind: "all",
      channels: ["#general"],
      user: "@alice",
    });
    expect(methods(calls)).toEqual([
      "search.messages",
      "users.list",
      "conversations.history",
      "files.list",
    ]);
    expect(calls[2]!.params.channel).toBe("C12345678");
    expect(calls[3]!.params).toMatchObject({
      channel: "C12345678",
      user: "U11111111",
    });
  });

  test("an unknown user is scanned once and filters nothing", async () => {
    const calls = await search({
      kind: "all",
      channels: ["C12345678"],
      user: "@nobody",
    });
    expect(methods(calls)).toEqual(["users.list", "conversations.history", "files.list"]);
    expect(calls[2]!.params.user).toBeUndefined();
  });

  test("a bad date still fails before any call", async () => {
    await expect(
      search({
        kind: "all",
        channels: ["#general"],
        user: "@alice",
        after: "yesterday",
      }),
    ).rejects.toThrow("Invalid date: yesterday (expected YYYY-MM-DD)");
  });
});
