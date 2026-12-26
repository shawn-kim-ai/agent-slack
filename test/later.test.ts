import { describe, expect, spyOn, test } from "bun:test";
import {
  fetchLaterItems,
  updateLaterMark,
  saveLater,
  removeLater,
  setLaterReminder,
  parseReminderDuration,
} from "../src/slack/later.ts";
import type { SlackApiClient } from "../src/slack/client.ts";
import { pruneEmpty } from "../src/lib/compact-json.ts";

function createClient(responses: Record<string, Record<string, unknown>>) {
  const calls: { method: string; params: Record<string, unknown>; multipart?: boolean }[] = [];
  const client = {
    api: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return responses[method] ?? { ok: true };
    },
    apiMultipart: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params, multipart: true });
      return responses[method] ?? { ok: true };
    },
  } as unknown as SlackApiClient;
  return { client, calls };
}

describe("fetchLaterItems", () => {
  test("returns counts only when countsOnly is true", async () => {
    const { client, calls } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "C123",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 100,
          },
        ],
        counts: {
          uncompleted_count: 5,
          archived_count: 1,
          completed_count: 10,
          total_count: 16,
        },
      },
    });

    const result = await fetchLaterItems(client, { countsOnly: true });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("saved.list");
    expect(result.counts).toEqual({
      in_progress: 5,
      archived: 1,
      completed: 10,
      total: 16,
    });
    expect(result.items).toHaveLength(0);
  });

  test("filters to message items only", async () => {
    const { client } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "Sa123",
            item_type: "reminder",
            ts: "",
            state: "in_progress",
            date_created: 100,
          },
          {
            item_id: "C123",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 200,
          },
        ],
        counts: { uncompleted_count: 2, archived_count: 0, completed_count: 0, total_count: 2 },
      },
      "conversations.info": { ok: true, channel: { name: "general" } },
      "conversations.history": {
        ok: true,
        messages: [{ ts: "1.1", text: "hello", user: "U1" }],
      },
    });

    const result = await fetchLaterItems(client);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.channel_id).toBe("C123");
  });

  test("filters by state", async () => {
    const { client } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "C1",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 100,
          },
          {
            item_id: "C2",
            item_type: "message",
            ts: "2.2",
            state: "completed",
            date_created: 200,
            date_completed: 300,
          },
          { item_id: "C3", item_type: "message", ts: "3.3", state: "archived", date_created: 150 },
        ],
        counts: { uncompleted_count: 1, archived_count: 1, completed_count: 1, total_count: 3 },
      },
      "conversations.info": { ok: true, channel: { name: "test" } },
      "conversations.history": { ok: true, messages: [{ ts: "2.2", text: "done", user: "U1" }] },
    });

    const result = await fetchLaterItems(client, { state: "completed" });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.state).toBe("completed");
    expect(result.items[0]?.date_completed).toBe(300);
  });

  test("state 'all' returns all items", async () => {
    const { client } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "C1",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 100,
          },
          { item_id: "C2", item_type: "message", ts: "2.2", state: "completed", date_created: 200 },
        ],
        counts: { uncompleted_count: 1, archived_count: 0, completed_count: 1, total_count: 2 },
      },
      "conversations.info": { ok: true, channel: { name: "test" } },
      "conversations.history": { ok: true, messages: [] },
    });

    const result = await fetchLaterItems(client, { state: "all" });

    expect(result.items).toHaveLength(2);
  });

  test("respects limit", async () => {
    const { client } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "C1",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 100,
          },
          {
            item_id: "C2",
            item_type: "message",
            ts: "2.2",
            state: "in_progress",
            date_created: 200,
          },
          {
            item_id: "C3",
            item_type: "message",
            ts: "3.3",
            state: "in_progress",
            date_created: 300,
          },
        ],
        counts: { uncompleted_count: 3, archived_count: 0, completed_count: 0, total_count: 3 },
      },
      "conversations.info": { ok: true, channel: { name: "test" } },
      "conversations.history": { ok: true, messages: [] },
    });

    const result = await fetchLaterItems(client, { limit: 2 });

    expect(result.items).toHaveLength(2);
  });

  test("hydrates message content", async () => {
    const { client } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "C123",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 100,
          },
        ],
        counts: { uncompleted_count: 1, archived_count: 0, completed_count: 0, total_count: 1 },
      },
      "conversations.info": { ok: true, channel: { name: "general", is_channel: true } },
      "conversations.history": {
        ok: true,
        messages: [
          {
            ts: "1.1",
            text: "Hello world",
            user: "U456",
            thread_ts: "1.0",
            reply_count: 3,
          },
        ],
      },
    });

    const result = await fetchLaterItems(client);

    expect(result.items).toHaveLength(1);
    const item = result.items[0]!;
    expect(item.channel_id).toBe("C123");
    expect(item.channel_name).toBe("general");
    expect(item.message?.author?.user_id).toBe("U456");
    expect(item.message?.content).toBe("Hello world");
    expect(item.message?.thread_ts).toBe("1.0");
    expect(item.message?.reply_count).toBe(3);
  });

  test("resolves DM user display names", async () => {
    const { client } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "D123",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 100,
          },
        ],
        counts: { uncompleted_count: 1, archived_count: 0, completed_count: 0, total_count: 1 },
      },
      "conversations.info": { ok: true, channel: { is_im: true, user: "U789" } },
      "conversations.history": { ok: true, messages: [{ ts: "1.1", text: "hi", user: "U789" }] },
      "users.info": {
        ok: true,
        user: { id: "U789", real_name: "Alice Smith", profile: { display_name: "alice" } },
      },
    });

    const result = await fetchLaterItems(client);

    expect(result.items[0]?.channel_name).toBe("alice");
  });

  test("truncates long message content", async () => {
    const longText = "x".repeat(5000);
    const { client } = createClient({
      "saved.list": {
        ok: true,
        saved_items: [
          {
            item_id: "C1",
            item_type: "message",
            ts: "1.1",
            state: "in_progress",
            date_created: 100,
          },
        ],
        counts: { uncompleted_count: 1, archived_count: 0, completed_count: 0, total_count: 1 },
      },
      "conversations.info": { ok: true, channel: { name: "test" } },
      "conversations.history": { ok: true, messages: [{ ts: "1.1", text: longText, user: "U1" }] },
    });

    const result = await fetchLaterItems(client, { maxBodyChars: 100 });

    expect(result.items[0]?.message?.content?.length).toBeLessThanOrEqual(103); // 100 + "\n…"
  });
});

describe("updateLaterMark", () => {
  test("sends mark=completed via multipart", async () => {
    const { client, calls } = createClient({});

    await updateLaterMark(client, { channelId: "C123", ts: "1.1", mark: "completed" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("saved.update");
    expect(calls[0]?.multipart).toBe(true);
    expect(calls[0]?.params).toEqual({
      item_id: "C123",
      item_type: "message",
      ts: "1.1",
      mark: "completed",
    });
  });

  test("sends mark=archived via multipart", async () => {
    const { client, calls } = createClient({});

    await updateLaterMark(client, { channelId: "C123", ts: "1.1", mark: "archived" });

    expect(calls[0]?.params.mark).toBe("archived");
    expect(calls[0]?.multipart).toBe(true);
  });

  test("sends mark=uncompleted via multipart", async () => {
    const { client, calls } = createClient({});

    await updateLaterMark(client, { channelId: "C123", ts: "1.1", mark: "uncompleted" });

    expect(calls[0]?.params.mark).toBe("uncompleted");
  });

  test("sends mark=unarchived via multipart", async () => {
    const { client, calls } = createClient({});

    await updateLaterMark(client, { channelId: "C123", ts: "1.1", mark: "unarchived" });

    expect(calls[0]?.params.mark).toBe("unarchived");
  });
});

describe("saveLater", () => {
  test("calls saved.add with correct params", async () => {
    const { client, calls } = createClient({});

    await saveLater(client, { channelId: "C123", ts: "1.1" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("saved.add");
    expect(calls[0]?.params).toEqual({
      item_id: "C123",
      item_type: "message",
      ts: "1.1",
    });
  });
});

describe("removeLater", () => {
  test("calls saved.delete with correct params", async () => {
    const { client, calls } = createClient({});

    await removeLater(client, { channelId: "C123", ts: "1.1" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("saved.delete");
    expect(calls[0]?.params).toEqual({
      item_id: "C123",
      item_type: "message",
      ts: "1.1",
    });
  });
});

describe("setLaterReminder", () => {
  test("calls saved.update via multipart with date_due", async () => {
    const { client, calls } = createClient({});

    await setLaterReminder(client, { channelId: "C123", ts: "1.1", dateDue: 1700000000 });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("saved.update");
    expect(calls[0]?.multipart).toBe(true);
    expect(calls[0]?.params).toEqual({
      item_id: "C123",
      item_type: "message",
      ts: "1.1",
      date_due: "1700000000",
    });
  });
});

describe("parseReminderDuration", () => {
  test("parses minutes", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = parseReminderDuration("30m");
    expect(result).toBeGreaterThanOrEqual(now + 30 * 60 - 2);
    expect(result).toBeLessThanOrEqual(now + 30 * 60 + 2);
  });

  test("parses hours", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = parseReminderDuration("2h");
    expect(result).toBeGreaterThanOrEqual(now + 2 * 3600 - 2);
    expect(result).toBeLessThanOrEqual(now + 2 * 3600 + 2);
  });

  test("parses fractional hours", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = parseReminderDuration("1.5h");
    expect(result).toBeGreaterThanOrEqual(now + 1.5 * 3600 - 2);
    expect(result).toBeLessThanOrEqual(now + 1.5 * 3600 + 2);
  });

  test("parses days", () => {
    const now = Math.floor(Date.now() / 1000);
    const result = parseReminderDuration("3d");
    expect(result).toBeGreaterThanOrEqual(now + 3 * 86400 - 2);
    expect(result).toBeLessThanOrEqual(now + 3 * 86400 + 2);
  });

  test("parses 'tomorrow' as next day 9 AM", () => {
    const result = parseReminderDuration("tomorrow");
    const date = new Date(result * 1000);
    expect(date.getHours()).toBe(9);
    expect(date.getMinutes()).toBe(0);

    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    expect(date.getDate()).toBe(tomorrow.getDate());
  });

  test("parses day names", () => {
    const result = parseReminderDuration("monday");
    const date = new Date(result * 1000);
    expect(date.getHours()).toBe(9);
    expect(date.getDay()).toBe(1); // Monday
  });

  test("passes through unix timestamps", () => {
    const result = parseReminderDuration("1700000000");
    expect(result).toBe(1700000000);
  });

  test("supports verbose unit names", () => {
    const now = Math.floor(Date.now() / 1000);

    const mins = parseReminderDuration("5 minutes");
    expect(mins).toBeGreaterThanOrEqual(now + 5 * 60 - 2);

    const hrs = parseReminderDuration("1 hour");
    expect(hrs).toBeGreaterThanOrEqual(now + 3600 - 2);

    const days = parseReminderDuration("2 days");
    expect(days).toBeGreaterThanOrEqual(now + 2 * 86400 - 2);
  });

  test("throws on invalid input", () => {
    expect(() => parseReminderDuration("banana")).toThrow("Invalid duration");
    expect(() => parseReminderDuration("")).toThrow("Invalid duration");
    expect(() => parseReminderDuration("abc123")).toThrow("Invalid duration");
  });
});

describe("fetchLaterItems channel names", () => {
  function fakeClient(onInfo: (call: number) => void = () => {}) {
    let infoCalls = 0;
    const saved_items = Array.from({ length: 9 }, (_, i) => ({
      item_id: `C${i % 3}`,
      item_type: "message",
      ts: `${i}.1`,
      state: "in_progress",
    }));
    const client = {
      api: async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "saved.list") {
          return { saved_items };
        }
        if (method === "conversations.info") {
          onInfo(++infoCalls);
          return { channel: { name: `chan-${params.channel}` } };
        }
        return { messages: [] };
      },
    } as unknown as SlackApiClient;
    return { client, infoCalls: () => infoCalls };
  }

  const unnamed = (result: Awaited<ReturnType<typeof fetchLaterItems>>) =>
    result.items.filter((item) => !item.channel_name).length;

  test("asks for each channel once", async () => {
    const fake = fakeClient();
    expect(unnamed(await fetchLaterItems(fake.client))).toBe(0);
    expect(fake.infoCalls()).toBe(3);
  });

  test("lets the other items retry after a quick failure", async () => {
    const fake = fakeClient((call) => {
      if (call === 1) {
        throw new Error("ratelimited");
      }
    });
    expect(unnamed(await fetchLaterItems(fake.client))).toBe(1);
  });

  test("does not wait a second time after a slow failure", async () => {
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const fake = fakeClient(() => {
      // Fails after the other items have started waiting on the shared call.
      queueMicrotask(() => (now = 20_000));
      throw new Error("timed out");
    });
    try {
      expect(unnamed(await fetchLaterItems(fake.client))).toBe(9);
      expect(fake.infoCalls()).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("fetchLaterItems paging", () => {
  type State = "in_progress" | "archived" | "completed";
  type Counts = Record<string, unknown> | undefined;
  const STATES: State[] = ["in_progress", "archived", "completed"];

  function savedItem(i: number, state: State) {
    const type: string = "message";
    return { item_id: `C${i % 3}`, item_type: type, ts: `${i}.1`, state, date_created: i };
  }

  function honestCounts(items: ReturnType<typeof savedItem>[]) {
    const n = (state: State) => items.filter((item) => item.state === state).length;
    return {
      uncompleted_count: n("in_progress"),
      archived_count: n("archived"),
      completed_count: n("completed"),
      total_count: n("in_progress") + n("archived") + n("completed"),
    };
  }

  function pagedClient(fake: { items: ReturnType<typeof savedItem>[]; counts: Counts }) {
    const { items, counts } = fake;
    const calls: string[] = [];
    const client = {
      api: async (method: string, params: Record<string, unknown> = {}) => {
        calls.push(method);
        if (method === "saved.list") {
          const start = Number(params.cursor ?? 0);
          const end = start + 50;
          return {
            saved_items: items.slice(start, end),
            counts: start === 0 ? counts : undefined,
            response_metadata: { next_cursor: end < items.length ? String(end) : "" },
          };
        }
        if (method === "conversations.info") {
          return { channel: { name: `chan-${params.channel}` } };
        }
        return { messages: [{ ts: params.latest, text: "hi" }] };
      },
    } as unknown as SlackApiClient;
    return { client, calls, pages: () => calls.filter((m) => m === "saved.list").length };
  }

  const open = Array.from({ length: 200 }, (_, i) => savedItem(i, "in_progress"));
  const withArchived = [savedItem(0, "archived"), savedItem(1, "archived"), ...open.slice(2)];

  test("stops once every item Slack counted has been seen", async () => {
    for (const items of [open, withArchived]) {
      const mock = pagedClient({ items, counts: honestCounts(items) });
      const result = await fetchLaterItems(mock.client, { state: "archived" });
      expect(mock.pages()).toBe(1);
      expect(result.next_cursor).toBeUndefined();
    }
  });

  test("scans every page when the counts are missing or contradict themselves", async () => {
    const honest = honestCounts(withArchived);
    const untrusted: Counts[] = [
      undefined,
      {},
      { ...honest, archived_count: undefined },
      { ...honest, total_count: undefined },
      { ...honest, archived_count: "2" },
      { ...honest, total_count: 999 },
      // fewer in progress than the first page already holds
      { ...honest, uncompleted_count: 1, total_count: 3 },
    ];
    for (const counts of untrusted) {
      const mock = pagedClient({ items: withArchived, counts });
      const result = await fetchLaterItems(mock.client, { state: "archived" });
      expect(mock.pages()).toBe(4);
      expect(result.items).toHaveLength(2);
    }
  });

  test("returns what a full scan returns, for honest counts over mixed item types", async () => {
    let seed = 1;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 60; run++) {
      const rare = STATES[rand(3)]!;
      const items = Array.from({ length: rand(180) }, (_, i) => ({
        // "other" stands for a state Slack's counts do not cover.
        ...savedItem(
          i,
          rand(20) === 0 ? rare : rand(15) === 0 ? ("other" as State) : STATES[rand(3)]!,
        ),
        item_type: rand(10) === 0 ? "reminder" : "message",
      }));
      // Slack may count every item or only messages.
      const known = items.filter((item) => STATES.includes(item.state));
      const counted = rand(2) ? known : known.filter((item) => item.item_type === "message");
      const options = { state: ([...STATES, "all"] as const)[rand(4)], limit: rand(60) };

      const fast = await fetchLaterItems(
        pagedClient({ items, counts: honestCounts(counted) }).client,
        options,
      );
      const full = await fetchLaterItems(pagedClient({ items, counts: undefined }).client, options);

      // What the CLI prints; counts differ only because the reference run has none.
      expect(pruneEmpty({ ...fast, counts: 0 })).toEqual(pruneEmpty({ ...full, counts: 0 }));
    }
  });
});
