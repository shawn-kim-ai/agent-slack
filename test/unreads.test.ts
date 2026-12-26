import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { SlackApiClient } from "../src/slack/client.ts";
import { fetchUnreads } from "../src/slack/unreads.ts";

const id = (i: number) => `C${String(i).padStart(8, "0")}`;

function mockSlack(count: number, fail: Record<string, (n: number) => string | undefined> = {}) {
  const calls: Record<string, number> = {};
  let inFlight = 0;
  let peak = 0;
  const api = async (method: string, params: Record<string, unknown>) => {
    const n = (calls[method] = (calls[method] ?? 0) + 1);
    peak = Math.max(peak, ++inFlight);
    await Promise.resolve();
    await Promise.resolve();
    inFlight--;
    const error = fail[method]?.(n);
    if (error) {
      throw new Error(error);
    }
    const all = Array.from({ length: count }, (_, i) => ({ id: id(i), name: `chan-${i}` }));
    if (method === "client.counts") {
      return { channels: all.map((c) => ({ id: c.id, has_unreads: true, last_read: "1.0" })) };
    }
    if (method === "users.conversations") {
      return { channels: all };
    }
    if (method === "conversations.info") {
      return { channel: all.find((c) => c.id === params.channel) };
    }
    return { messages: [{ ts: "2.0", text: "hi" }] };
  };
  return { client: { api } as unknown as SlackApiClient, calls, peak: () => peak };
}

describe("fetchUnreads", () => {
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  afterEach(() => stderr.mockClear());

  test("reads names from users.conversations and limits calls in flight", async () => {
    const slack = mockSlack(100);
    const { channels } = await fetchUnreads(slack.client);

    expect(channels.map((c) => c.channel_name)).toEqual(
      Array.from({ length: 100 }, (_, i) => `chan-${i}`),
    );
    expect(slack.calls["users.conversations"]).toBe(1);
    expect(slack.calls["conversations.info"]).toBeUndefined();
    expect(slack.peak()).toBeLessThanOrEqual(41);
    expect(stderr).not.toHaveBeenCalled();
  });

  test("does not list memberships for 20 or fewer unread channels", async () => {
    const slack = mockSlack(20);
    await fetchUnreads(slack.client);

    expect(slack.calls["users.conversations"]).toBeUndefined();
    expect(slack.calls["conversations.info"]).toBe(20);
  });

  test("asks conversations.info when users.conversations is refused", async () => {
    const slack = mockSlack(30, { "users.conversations": () => "enterprise_is_restricted" });
    const { channels } = await fetchUnreads(slack.client, { includeMessages: false });

    expect(channels.every((c) => c.channel_name)).toBe(true);
    expect(slack.calls["conversations.info"]).toBe(30);
    expect(stderr).not.toHaveBeenCalled();
  });

  test("stops calling a rate-limited method and warns once", async () => {
    const slack = mockSlack(100, {
      "conversations.history": (n) => (n > 50 ? "ratelimited" : undefined),
    });
    const { channels } = await fetchUnreads(slack.client);

    expect(channels.filter((c) => c.messages)).toHaveLength(50);
    expect(slack.calls["conversations.history"]).toBeLessThanOrEqual(70);
    expect(stderr.mock.calls).toEqual([
      [
        "Warning: 100 unread conversations; could not load 0 names and 50 message lists. First error: ratelimited",
      ],
    ]);
  });
});
