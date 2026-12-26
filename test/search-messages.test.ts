import { describe, expect, spyOn, test } from "bun:test";
import type { SlackApiClient, SlackAuth } from "../src/slack/client.ts";
import { searchMessagesViaSearchApi } from "../src/slack/search-messages.ts";

const auth: SlackAuth = { auth_type: "standard", token: "xoxb-test" };
const tsList = Array.from({ length: 60 }, (_, i) => `${1700000000 + i}.000001`);

// `reply` can reject a call; it sees the call number and how many calls are in flight.
async function search(reply: (call: number, inFlight: number) => void = () => {}) {
  const peaks: number[] = [];
  let inFlight = 0;
  const client = {
    api: async (_method: string, params: Record<string, unknown>) => {
      const call = peaks.push(++inFlight);
      const load = inFlight;
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      reply(call, load);
      return { messages: [{ ts: params.latest, text: "hi" }] };
    },
  } as unknown as SlackApiClient;
  const result = await searchMessagesViaSearchApi(client, {
    auth,
    slack_query: "x",
    limit: tsList.length,
    maxContentChars: 100,
    contentType: "any",
    download: false,
    rawMatches: tsList.map((ts) => ({ ts, channel: { id: "C12345678" } })),
  });
  return { found: result.messages.map((m) => m.ts), peaks };
}

const rateLimit = () => {
  throw new Error("Slack API call conversations.history was rate limited");
};

describe("search message hydration", () => {
  test("overlaps the first 40 fetches only, with no extra calls, and keeps order", async () => {
    const { found, peaks } = await search();
    expect(found).toEqual(tsList);
    expect(peaks).toHaveLength(60);
    expect(Math.max(...peaks.slice(0, 40))).toBe(5);
    expect(Math.max(...peaks.slice(40))).toBe(1);
  });

  test("loses nothing to a limit on calls in flight", async () => {
    for (const max of [1, 2, 3]) {
      const { found } = await search((_call, load) => load > max && rateLimit());
      expect(found).toEqual(tsList);
    }
  });

  test("under a quota, still asks for every message and warns once", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { found, peaks } = await search((call) => call > 8 && rateLimit());
      expect(found).toHaveLength(8);
      // 60 messages, plus one retry for each call rejected while overlapping.
      expect(peaks.length).toBeLessThanOrEqual(60 + 5);
      expect(warn.mock.calls).toEqual([[expect.stringContaining("skipped 52 of 60 messages")]]);
    } finally {
      warn.mockRestore();
    }
  });
});
