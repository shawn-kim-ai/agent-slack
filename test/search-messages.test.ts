import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlackApiClient, SlackAuth } from "../src/slack/client.ts";
import {
  searchMessagesInChannelsFallback,
  searchMessagesViaSearchApi,
} from "../src/slack/search-messages.ts";

const auth: SlackAuth = { auth_type: "standard", token: "xoxb-test" };
const tsList = Array.from({ length: 30 }, (_, i) => `${1700000000 + i}.000001`);
const rawMatches = tsList.map((ts) => ({ ts, channel: { id: "C12345678" } }));
const base = { auth, maxContentChars: 100, contentType: "any", download: false } as const;

// Every call waits one macrotask, so calls overlap; earlier messages answer later.
function fakeClient(reply: (call: number, ts: string) => Record<string, unknown>) {
  const stats = { calls: 0, inFlight: 0, peak: 0 };
  const client = {
    api: async (_method: string, params: Record<string, unknown>) => {
      const call = ++stats.calls;
      stats.peak = Math.max(stats.peak, ++stats.inFlight);
      await new Promise((r) => setTimeout(r, 5 - (call % 5)));
      stats.inFlight--;
      return reply(call, String(params.latest));
    },
  } as unknown as SlackApiClient;
  return { client, stats };
}

const found = (ts: string) => ({ messages: [{ ts, text: ts }] });

afterEach(() => {
  delete process.env.XDG_RUNTIME_DIR;
});

describe("search message hydration", () => {
  test("overlaps history calls without adding any, and keeps order", async () => {
    const { client, stats } = fakeClient((_call, ts) => found(ts));
    const result = await searchMessagesViaSearchApi(client, {
      ...base,
      slack_query: "x",
      limit: 30,
      rawMatches,
    });
    expect(stats).toMatchObject({ calls: 30, peak: 5 });
    expect(result.messages.map((m) => m.ts)).toEqual(tsList);
  });

  test("after a quota limit, still asks for every message, like a one-at-a-time run", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { client, stats } = fakeClient((call, ts) => {
        if (call > 8) {
          throw new Error("Slack API call conversations.history was rate limited");
        }
        return found(ts);
      });
      const result = await searchMessagesViaSearchApi(client, {
        ...base,
        slack_query: "x",
        limit: 30,
        rawMatches,
      });
      expect(result.messages).toHaveLength(8);
      expect(stats.calls).toBeGreaterThanOrEqual(30);
      expect(stats.calls).toBeLessThanOrEqual(30 + 5);
      expect(warn.mock.calls).toEqual([[expect.stringContaining("skipped 22 of 30 messages")]]);
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  test("downloads a file shared by several matches once, in both search paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-slack-search-"));
    process.env.XDG_RUNTIME_DIR = dir;
    const originalFetch = globalThis.fetch;
    let downloads = 0;
    globalThis.fetch = (async () => {
      downloads++;
      return new Response("x", { headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;
    try {
      const files = [{ id: "F1", mode: "hosted", url_private_download: "https://files.test/f" }];
      const message = (ts: string) => ({ ts, text: "hi", files });
      const viaApi = fakeClient((_call, ts) => ({ messages: [message(ts)] }));
      const viaHistory = fakeClient(() => ({ messages: tsList.slice(0, 3).map(message) }));
      const input = { ...base, download: true, limit: 3 };
      const results = [
        await searchMessagesViaSearchApi(viaApi.client, {
          ...input,
          slack_query: "x",
          rawMatches: rawMatches.slice(0, 3),
        }),
      ];
      expect(downloads).toBe(1);
      await rm(dir, { recursive: true, force: true });
      results.push(
        await searchMessagesInChannelsFallback(viaHistory.client, {
          ...input,
          query: "",
          channels: ["C12345678"],
        }),
      );
      expect(downloads).toBe(2);
      for (const result of results) {
        expect(result.messages.map((m) => m.files?.length)).toEqual([1, 1, 1]);
      }
    } finally {
      globalThis.fetch = originalFetch;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a file without a URL still counts when an earlier message supplied it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-slack-search-"));
    process.env.XDG_RUNTIME_DIR = dir;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("x", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    try {
      const { client } = fakeClient(() => ({
        messages: [
          { ts: "3.0", text: "a", files: [{ id: "F1", url_private: "https://files.test/f" }] },
          { ts: "2.0", text: "b", files: [{ id: "F1" }] },
          { ts: "1.0", text: "c" },
        ],
      }));
      const result = await searchMessagesInChannelsFallback(client, {
        ...base,
        contentType: "text",
        download: true,
        limit: 1,
        query: "",
        channels: ["C12345678"],
      });
      expect(result.messages.map((m) => m.ts)).toEqual(["1.0"]);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
