import { describe, expect, test } from "bun:test";
import { handleMessageList } from "../src/cli/message-read-actions.ts";

const ROOT = "1.000001";
const thread = [
  { ts: ROOT, text: "root", reply_count: 3 },
  { ts: "2.000002", thread_ts: ROOT, text: "old" },
  { ts: "3.000003", thread_ts: ROOT, text: "seen" },
  { ts: "4.000004", thread_ts: ROOT, text: "new" },
];

// This Slack ignores oldest/latest, so the result must come from the local filter.
async function list(targetInput: string, options: Record<string, unknown>) {
  const replies: Record<string, unknown>[] = [];
  const client = {
    api: async (method: string, params: Record<string, unknown>) => {
      if (method === "conversations.history") {
        return { messages: [thread.find((m) => m.ts === params.latest)] };
      }
      replies.push(params);
      return { messages: thread };
    },
  };
  const ctx = {
    effectiveWorkspaceUrl: () => undefined,
    assertWorkspaceSpecifiedForChannelNames: async () => {},
    withAutoRefresh: ({ work }: { work: () => unknown }) => work(),
    getClientForWorkspace: async () => ({ client, auth: {} }),
  };
  const out = await handleMessageList({
    ctx: ctx as never,
    targetInput,
    options: { maxBodyChars: "8000", ...options } as never,
  });
  const messages = (out.messages ?? []) as { ts: string }[];
  return { ts: messages.map((m) => m.ts), params: replies.at(-1)! };
}

describe("message list thread range", () => {
  test.each([
    ["--thread-ts", "C12345678", { threadTs: ROOT }],
    ["--ts", "C12345678", { ts: ROOT }],
    ["URL", "https://x.slack.com/archives/C12345678/p1000001", {}],
  ])("%s form sends and applies exclusive bounds, root included", async (_, target, options) => {
    const newer = await list(target, { ...options, oldest: "3.000003" });
    expect(newer.params.oldest).toBe("3.000003");
    expect(newer.ts).toEqual(["4.000004"]);

    const older = await list(target, { ...options, latest: "3.000003" });
    expect(older.params.latest).toBe("3.000003");
    expect(older.ts).toEqual([ROOT, "2.000002"]);
  });

  test("without bounds, or with non-numeric ones, keeps the whole thread", async () => {
    const all = thread.map((m) => m.ts);
    for (const options of [{}, { oldest: "", latest: "" }, { oldest: "yesterday" }]) {
      const result = await list("C12345678", { threadTs: ROOT, ...options });
      expect(result.ts).toEqual(all);
      expect(result.params.oldest).toBe(options.oldest || undefined);
    }
  });
});
