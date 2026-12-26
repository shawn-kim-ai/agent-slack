import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlackApiClient, SlackAuth } from "../src/slack/client.ts";
import { toCompactMessage } from "../src/slack/messages.ts";
import {
  type ContentType,
  passesContentTypeFilter,
  searchMessagesInChannelsFallback,
  searchMessagesViaSearchApi,
} from "../src/slack/search-messages.ts";

const auth: SlackAuth = { auth_type: "standard", token: "xoxb-test" };
const originalFetch = globalThis.fetch;
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-slack-faults-"));
  process.env.XDG_RUNTIME_DIR = dir;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.XDG_RUNTIME_DIR;
  await rm(dir, { recursive: true, force: true });
});

const tsList = Array.from({ length: 12 }, (_, i) => `${1700000000 + i}.000001`);
const rawMatches = tsList.map((ts) => ({ ts, channel: { id: "C12345678" } }));
const snippet = (i: number) => ({
  id: `F${i}`,
  mode: "snippet",
  url_private_download: `https://files.test/${i}`,
});

// A Slack that rejects when more than `max` requests are in flight, or drops chosen requests.
function fakeSlack(fault: { max?: number; drop?: (request: number) => boolean }) {
  let inFlight = 0;
  let requests = 0;
  const request = async (): Promise<"ok" | "rejected"> => {
    const n = ++requests;
    const over = ++inFlight > (fault.max ?? Infinity);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    if (fault.drop?.(n)) {
      throw new Error("ECONNRESET");
    }
    return over ? "rejected" : "ok";
  };
  globalThis.fetch = (async () =>
    (await request()) === "ok"
      ? new Response("x", { headers: { "content-type": "text/plain" } })
      : new Response("", { status: 429 })) as unknown as typeof fetch;
  return {
    api: async (method: string, params: Record<string, unknown>) => {
      if ((await request()) === "rejected") {
        throw new Error(`Slack API call ${method} was rate limited`);
      }
      if (method === "files.info") {
        return { file: { title: "t" } };
      }
      const i = tsList.indexOf(String(params.latest));
      return { messages: [{ ts: tsList[i], text: "hi", files: [snippet(i)] }] };
    },
  } as unknown as SlackApiClient;
}

async function search(client: SlackApiClient) {
  await rm(dir, { recursive: true, force: true });
  return searchMessagesViaSearchApi(client, {
    auth,
    slack_query: "x",
    limit: 12,
    maxContentChars: 100,
    contentType: "any",
    download: true,
    rawMatches,
  });
}

describe("search under faults", () => {
  test("gives the one-at-a-time result under a burst limit or dropped requests", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const expected = await search(fakeSlack({}));
      expect(expected.messages).toHaveLength(12);
      for (const fault of [
        { max: 1 },
        { max: 2 },
        { max: 3 },
        { drop: (n: number) => n % 7 === 0 },
      ]) {
        expect(await search(fakeSlack(fault))).toEqual(expected);
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  }, 30_000);
});

// The reference is the old loop: one message at a time, downloading before the next one.
describe("channel search", () => {
  test("matches a one-at-a-time search over seeded random histories", async () => {
    let seed = 1;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    globalThis.fetch = (async () =>
      new Response("x", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    const types: ContentType[] = ["any", "text", "image", "snippet", "file"];

    for (let round = 0; round < 60; round++) {
      const history = Array.from({ length: rnd(9) }, (_, i) => ({
        ts: `${1700000000 - i}.000001`,
        user: rnd(2) ? "U11111111" : "U22222222",
        text: "hi",
        files: Array.from({ length: rnd(3) }, () => {
          const id = `F${rnd(4)}`;
          return {
            id,
            mode: rnd(2) ? "snippet" : "hosted",
            mimetype: rnd(2) ? "image/png" : "text/plain",
            url_private: rnd(2) ? `https://files.test/${id}` : undefined,
          };
        }),
      }));
      const contentType = types[rnd(types.length)]!;
      const limit = 1 + rnd(4);
      const user = rnd(3) ? undefined : "U11111111";
      const client = {
        api: async () => ({ messages: history }),
      } as unknown as SlackApiClient;

      const seen: Record<string, { ok: true; path: string }> = {};
      const expected: string[] = [];
      for (const m of history.filter((h) => !user || h.user === user)) {
        for (const f of m.files.filter((x) => x.url_private)) {
          seen[f.id] = { ok: true, path: f.id };
        }
        const summary = { channel_id: "C12345678", markdown: "hi", ...m };
        const compact = toCompactMessage(summary, { downloadedPaths: seen });
        if (passesContentTypeFilter(compact, contentType)) {
          expected.push(`${m.ts} ${compact.files?.length ?? 0}`);
        }
        if (expected.length >= limit) {
          break;
        }
      }

      const result = await searchMessagesInChannelsFallback(client, {
        auth,
        query: "",
        channels: ["C12345678"],
        user,
        limit,
        maxContentChars: 100,
        contentType,
        download: true,
      });
      expect(result.messages.map((m) => `${m.ts} ${m.files?.length ?? 0}`)).toEqual(expected);
    }
  });
});
