import { describe, expect, test } from "bun:test";
import type { SlackApiClient } from "../src/slack/client.ts";
import { createHistoryPager } from "../src/slack/history-pages.ts";
import { fetchChannelHistory } from "../src/slack/messages.ts";
import { searchMessagesInChannelsFallback } from "../src/slack/search-messages.ts";

async function pageSizes(input: { pages: number; browser?: boolean; refuse?: string }) {
  const sizes: number[] = [];
  const client = {
    isBrowserAuth: input.browser ?? true,
    api: async (_method: string, params: { limit: number }) => {
      sizes.push(params.limit);
      if (input.refuse && params.limit > 200) {
        throw new Error(input.refuse);
      }
      return {};
    },
  } as unknown as SlackApiClient;
  const historyPage = createHistoryPager(client);
  for (let page = 0; page < input.pages; page++) {
    await historyPage({ limit: 200 }, page);
  }
  return sizes;
}

describe("channel history page size", () => {
  test("starts at 200 and grows to 999", async () => {
    expect(await pageSizes({ pages: 5 })).toEqual([200, 400, 800, 999, 999]);
  });

  test("goes back to 200 for good when a large page fails", async () => {
    expect(await pageSizes({ pages: 4, refuse: "invalid_limit" })).toEqual([
      200, 400, 200, 200, 200,
    ]);
  });

  test("does not retry rate limit or auth errors", async () => {
    for (const refuse of ["was rate limited", "Slack HTTP 429", "ratelimited", "invalid_auth"]) {
      await expect(pageSizes({ pages: 2, refuse })).rejects.toThrow(refuse);
    }
  });

  test("keeps 200 for standard tokens", async () => {
    expect(await pageSizes({ pages: 3, browser: false })).toEqual([200, 200, 200]);
  });
});

describe("long channel reads", () => {
  function twoPages() {
    const sizes: number[] = [];
    const client = {
      isBrowserAuth: true,
      api: async (_method: string, params: { limit: number }) => {
        sizes.push(params.limit);
        const more = sizes.length === 1;
        return {
          messages: [{ ts: `${3 - sizes.length}.000000`, text: "hi" }],
          has_more: more,
          response_metadata: { next_cursor: more ? "next" : "" },
        };
      },
    } as unknown as SlackApiClient;
    return { client, sizes };
  }

  test("search asks for a larger second page", async () => {
    const { client, sizes } = twoPages();
    await searchMessagesInChannelsFallback(client, {
      auth: { auth_type: "standard", token: "xoxb-fixture" },
      query: "",
      channels: ["C00000001"],
      limit: 20,
      maxContentChars: 100,
      contentType: "any",
      download: false,
    });
    expect(sizes).toEqual([200, 400]);
  });

  test("list with a reaction filter asks for a larger second page", async () => {
    const { client, sizes } = twoPages();
    await fetchChannelHistory(client, {
      channelId: "C00000001",
      oldest: "0",
      withoutReactions: ["eyes"],
    });
    expect(sizes).toEqual([200, 400]);
  });
});
