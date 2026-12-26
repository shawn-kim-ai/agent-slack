import { describe, expect, test } from "bun:test";
import type { SlackApiClient } from "../src/slack/client.ts";
import { searchMessagesInChannelsFallback } from "../src/slack/search-messages.ts";

// 2023-11-14T23:59:59Z is 1700006399.
const stamps = ["1700100000.000000", "1700006400.000000", "1700006399.000000", "1699990000.000000"];

async function search(api: (params: Record<string, unknown>) => Record<string, unknown>) {
  const calls: Record<string, unknown>[] = [];
  const client = {
    api: async (_method: string, params: Record<string, unknown>) => {
      calls.push(params);
      return api(params);
    },
  } as unknown as SlackApiClient;
  const out = await searchMessagesInChannelsFallback(client, {
    auth: { auth_type: "standard", token: "xoxb-fixture" },
    query: "",
    channels: ["C00000001"],
    before: "2023-11-14",
    limit: 20,
    maxContentChars: 100,
    contentType: "any",
    download: false,
  });
  return { calls, found: out.messages.map((m) => m.ts) };
}

const page = (list: string[]) => ({ messages: list.map((ts) => ({ ts, text: "hi" })) });

describe("channel search with --before", () => {
  test("asks Slack to start at the end of the date", async () => {
    const { calls, found } = await search((p) =>
      page(stamps.filter((ts) => Number(ts) < Number(p.latest ?? Infinity))),
    );
    expect(calls.map((c) => c.latest)).toEqual(["1700006400.000000"]);
    expect(found).toEqual(stamps.slice(2));
  });

  test("keeps the date check when Slack ignores latest", async () => {
    const { found } = await search(() => page(stamps));
    expect(found).toEqual(stamps.slice(2));
  });

  test("pages without latest when Slack refuses it", async () => {
    const { calls, found } = await search((p) => {
      if (p.latest) {
        throw new Error("An API error occurred: invalid_ts_latest");
      }
      return page(stamps);
    });
    expect(calls).toHaveLength(2);
    expect(found).toEqual(stamps.slice(2));
  });
});
