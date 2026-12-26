import { describe, expect, test } from "bun:test";
import { fetchMessage, fetchThread } from "../src/slack/messages.ts";

describe("fetchThread", () => {
  test("returns the thread root and replies in chronological order", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const client = {
      api: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return {
          messages: [
            { ts: "2.000002", thread_ts: "1.000001", text: "reply", user: "U22222222" },
            { ts: "1.000001", text: "root", user: "U11111111" },
          ],
        };
      },
    };

    const messages = await fetchThread(client as never, {
      channelId: "C12345678",
      threadTs: "1.000001",
    });

    expect(calls).toEqual([
      {
        method: "conversations.replies",
        params: {
          channel: "C12345678",
          ts: "1.000001",
          limit: 200,
          cursor: undefined,
          include_all_metadata: undefined,
        },
      },
    ]);
    expect(messages.map(({ ts, text }) => ({ ts, text }))).toEqual([
      { ts: "1.000001", text: "root" },
      { ts: "2.000002", text: "reply" },
    ]);
  });
});

describe("fetchMessage on a thread reply", () => {
  const ref = {
    workspace_url: "https://example.slack.com",
    channel_id: "C12345678",
    message_ts: "3.000003",
    thread_ts_hint: "1.000001",
    raw: "",
  };
  const root = { ts: "1.000001", text: "root" };
  const reply = { ts: "3.000003", thread_ts: "1.000001", text: "reply" };

  async function run(probe: () => unknown, history: unknown[] = []) {
    const replies: Record<string, unknown>[] = [];
    const methods: string[] = [];
    const client = {
      api: async (method: string, params: Record<string, unknown>) => {
        methods.push(method.replace("conversations.", ""));
        if (method === "conversations.history") {
          return { messages: history };
        }
        replies.push(params);
        if (params.oldest) {
          return probe();
        }
        return params.cursor
          ? { messages: [reply] }
          : { messages: [root], response_metadata: { next_cursor: "next" } };
      },
    };
    const msg = await fetchMessage(client as never, { ref });
    return { text: msg.text, replies, methods };
  }

  test("asks for that reply only, without reading channel history", async () => {
    const { text, replies, methods } = await run(() => ({ messages: [root, reply] }));
    expect(text).toBe("reply");
    expect(methods).toEqual(["replies"]);
    expect(replies[0]).toMatchObject({
      oldest: "3.000003",
      latest: "3.000003",
      inclusive: true,
      limit: 5,
    });
  });

  const refused = () => {
    throw Object.assign(new Error("invalid_arguments"), {
      data: { ok: false, error: "invalid_arguments" },
    });
  };

  test("reads history, then the thread, when the first request misses or is refused", async () => {
    for (const probe of [() => ({ messages: [root] }), refused]) {
      const { text, methods } = await run(probe);
      expect(text).toBe("reply");
      expect(methods).toEqual(["replies", "history", "replies", "replies", "replies"]);
    }
  });

  test("takes a broadcast reply from channel history", async () => {
    const broadcast = { ...reply, subtype: "thread_broadcast" };
    const { text, methods } = await run(
      () => ({ messages: [root, { ...broadcast, text: "full reply" }] }),
      [broadcast],
    );
    expect(text).toBe("reply");
    expect(methods).toEqual(["replies", "history"]);
  });

  test("does not scan after a repeated rate limit or network error", async () => {
    for (const error of [
      new Error("socket closed"),
      Object.assign(new Error("ratelimited"), { data: { ok: false, error: "ratelimited" } }),
    ]) {
      const probe = () => {
        throw error;
      };
      await expect(run(probe)).rejects.toBe(error);
      // Channel history still answers when only the first request fails.
      expect((await run(probe, [reply])).methods).toEqual(["replies", "history"]);
    }
  });
});
