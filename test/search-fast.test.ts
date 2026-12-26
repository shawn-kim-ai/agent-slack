import { describe, expect, test } from "bun:test";
import { searchSlack } from "../src/slack/search.ts";
import type { SlackApiClient, SlackAuth } from "../src/slack/client.ts";

const AUTH: SlackAuth = { auth_type: "standard", token: "xoxb-test" };
const USERS = ["U11111111", "U22222222", "U33333333"];
const CHANNEL = "C12345678";
type Msg = Record<string, unknown> & { ts: string };

const rich = (user: string, words: string) => [
  {
    type: "rich_text",
    elements: [
      {
        type: "rich_text_section",
        elements: [
          { type: "text", text: words },
          { type: "user", user_id: user },
        ],
      },
    ],
  },
];

// Human messages in every shape search can return. `thread` marks a reply or a root with replies.
function randomMessages(seed: number, count: number): { full: Msg; thread?: string }[] {
  let state = seed;
  const pick = (n: number) => (state = (state * 48271) % 2147483647) % n;
  return Array.from({ length: count }, (_, i) => {
    const ts = `17000${String(10000 + i)}.000001`;
    const user = USERS[pick(3)]!;
    const mention = USERS[pick(3)]!;
    const words = ["hello ", "a < b & c ", "*bold* ", ""][pick(4)]!;
    const full: Msg = { ts, user, text: `${words}<@${mention}>` };
    const shape = pick(7);
    if (shape <= 2) {
      full.blocks = rich(mention, words);
    } else if (shape === 3) {
      full.blocks = [{ type: "header", text: { type: "plain_text", text: "Title" } }];
      full.text = ["Title", "other words"][pick(2)]!;
    } else if (shape === 4) {
      full.attachments = [
        {
          is_share: true,
          from_url: `https://x.slack.com/archives/${CHANNEL}/p1700000000000001?thread_ts=1700000000.000001&cid=${CHANNEL}`,
          text: `shared <@${mention}>`,
          reply_count: 2,
        },
      ];
    } else if (shape === 5) {
      full.text = "";
    }
    if (pick(3) === 0) {
      full.files = [
        {
          id: `F${i}`,
          name: "a.txt",
          mimetype: "text/plain",
          mode: pick(2) ? "snippet" : "hosted",
          url_private_download: `https://files.slack.com/F${i}`,
        },
      ];
    }
    const kind = pick(3);
    return {
      full,
      thread: kind === 0 ? undefined : kind === 1 ? ts : "1600000000.000001",
    };
  });
}

function setup(
  items: { full: Msg; thread?: string }[],
  toMatch: (full: Msg) => Record<string, unknown> = (full) => full,
) {
  const calls: string[] = [];
  const matches = items.map(({ full, thread }) => ({
    ...toMatch(full),
    channel: { id: CHANNEL },
    permalink: `https://x.slack.com/archives/${CHANNEL}/p${full.ts.replace(".", "")}${
      thread ? `?thread_ts=${thread}&cid=${CHANNEL}` : ""
    }`,
  }));
  const client = {
    api: async (method: string, params: { latest?: string; ts?: string; user?: string }) => {
      calls.push(method);
      if (method === "search.messages") {
        return { messages: { matches } };
      }
      if (method === "users.info") {
        return { user: { id: params.user, name: `n${params.user}` } };
      }
      if (method === "files.info") {
        return { file: { content: "x" } };
      }
      const replies = items.filter((m) => m.thread && m.thread !== m.full.ts);
      const found =
        method === "conversations.history"
          ? items.filter((m) => !replies.includes(m) && m.full.ts === params.latest)
          : replies.filter((m) => m.thread === params.ts);
      return {
        messages: found.map(({ full, thread }) => ({
          ...full,
          thread_ts: thread,
          reply_count: thread === full.ts ? 1 : undefined,
        })),
      };
    },
  } as unknown as SlackApiClient;
  return { calls, client };
}

async function search(
  client: SlackApiClient,
  options: { fast?: boolean; content_type?: "any" | "text" | "file"; download?: boolean },
) {
  return JSON.stringify(
    await searchSlack({
      client,
      auth: AUTH,
      options: {
        query: "x",
        kind: "messages",
        limit: 200,
        download: false,
        resolve_users: true,
        ...options,
      },
    }),
  );
}

describe("search messages --fast", () => {
  test("prints the same as the default for human messages", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const items = randomMessages(seed, 12);
      for (const content_type of ["any", "text", "file"] as const) {
        const slow = setup(items);
        const fast = setup(items);
        expect(await search(fast.client, { fast: true, content_type })).toBe(
          await search(slow.client, { content_type }),
        );
        expect(fast.calls.length).toBeLessThanOrEqual(slow.calls.length);
      }
    }
  });

  test("makes no follow-up call for a match that `text` cannot change", async () => {
    const ts = "1700000000.000001";
    const full = { ts, user: USERS[0]!, text: "hi ", blocks: rich(USERS[1]!, "hi ") };
    const { calls, client } = setup([{ full, thread: "1600000000.000001" }]);
    const out = await search(client, { fast: true, download: false });
    expect(JSON.parse(out).messages).toHaveLength(1);
    expect(calls.filter((m) => m.startsWith("conversations."))).toEqual([]);
  });

  test.each([
    ["no blocks", { text: "full" }],
    ["header-only blocks", { text: "full", blocks: [{ type: "header", text: { text: "T" } }] }],
    ["no content at all", { text: "" }],
    ["a mention only in `text`", { text: `<@${USERS[2]}>`, blocks: rich(USERS[1]!, "hi ") }],
  ])("fetches the message when the match has %s", async (_name, shape) => {
    const full = { ts: "1700000000.000001", user: USERS[0]!, ...shape };
    // A header-only match whose `text` repeats the header hides what the message's `text` says.
    const toMatch = (m: Msg) =>
      "full" === m.text ? { ...m, text: (m.blocks ? "T" : "match") as string } : m;
    const slow = setup([{ full }], toMatch);
    const fast = setup([{ full }], toMatch);
    expect(await search(fast.client, { fast: true })).toBe(await search(slow.client, {}));
    expect(fast.calls).toContain("conversations.history");
  });

  test("a bot message keeps the match's author", async () => {
    const full = {
      ts: "1700000000.000001",
      bot_id: "B1",
      text: "done ",
      blocks: rich(USERS[1]!, "done "),
    };
    for (const user of [undefined, USERS[0]]) {
      const toMatch = ({ bot_id: _, ...m }: Msg) => ({ ...m, user });
      const slow = JSON.parse(await search(setup([{ full }], toMatch).client, {}));
      const fast = JSON.parse(await search(setup([{ full }], toMatch).client, { fast: true }));
      expect(slow.messages[0].author).toEqual({ bot_id: "B1" });
      expect(fast.messages[0].author).toEqual(user ? { user_id: user } : undefined);
      expect(fast.messages[0].content).toBe(slow.messages[0].content);
    }
  });
});
