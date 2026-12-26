import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  searchMessagesInChannelsFallback,
  searchMessagesViaSearchApi,
  type ContentType,
} from "../src/slack/search-messages.ts";
import type { SlackApiClient, SlackAuth } from "../src/slack/client.ts";

const AUTH: SlackAuth = { auth_type: "standard", token: "xoxb-test" };
const originalFetch = globalThis.fetch;
const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;

const file = (id: string, { mode = "snippet", url = false }) => ({
  id,
  mode,
  mimetype: mode === "snippet" ? "text/plain" : "image/png",
  ...(url ? { url_private: `https://files.slack.com/${id}` } : {}),
});
// Newest first. F1 has a URL only on the first message; F2 never has one.
const HISTORY = [
  [file("F1", { url: true })],
  [file("F3", { mode: "hosted", url: true })],
  [file("F1", {})],
  [file("F2", {})],
  [],
].map((files, i) => ({ ts: `170000000${9 - i}.000001`, text: "hello", files }));

const client = {
  api: async (method: string, params: { latest?: string }) => {
    if (method === "files.info") {
      throw new Error("not available");
    }
    return { messages: HISTORY.filter((m) => !params.latest || m.ts <= params.latest) };
  },
} as unknown as SlackApiClient;

describe("search messages downloads only for shown messages", () => {
  let tempDir: string;
  let downloads: string[];

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agent-slack-test-"));
    process.env.XDG_RUNTIME_DIR = tempDir;
    downloads = [];
    globalThis.fetch = (async (url: string) => {
      downloads.push(url.split("/").at(-1)!);
      return new Response("x", { status: url.endsWith("F3") ? 500 : 200 });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalRuntimeDir;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  const cases: {
    contentType: ContentType;
    limit?: number;
    shown: number[];
    fetched: string[];
  }[] = [
    { contentType: "any", shown: [0, 1, 2, 3, 4], fetched: ["F1", "F3"] },
    { contentType: "text", shown: [3, 4], fetched: [] },
    // Message 2 keeps F1 although message 0 had the URL.
    { contentType: "snippet", shown: [0, 2], fetched: ["F1"] },
    // A failed download still lists the file.
    { contentType: "image", shown: [1], fetched: ["F3"] },
    { contentType: "file", limit: 1, shown: [0], fetched: ["F1"] },
  ];

  for (const path of ["history", "search API"]) {
    for (const { contentType, limit = 10, shown, fetched } of cases) {
      // --no-download must show the same messages and list the same files.
      for (const download of [true, false]) {
        const name = `${path}, --content-type ${contentType}${download ? "" : " --no-download"}`;
        test(name, async () => {
          const input = { auth: AUTH, limit, maxContentChars: 100, contentType, download };
          const result =
            path === "history"
              ? await searchMessagesInChannelsFallback(client, {
                  ...input,
                  query: "hello",
                  channels: ["C00000001"],
                })
              : await searchMessagesViaSearchApi(client, {
                  ...input,
                  slack_query: "hello",
                  rawMatches: HISTORY.map((m) => ({ ts: m.ts, channel: { id: "C00000001" } })),
                });

          expect(result.messages.map((m) => m.ts)).toEqual(shown.map((i) => HISTORY[i]!.ts));
          expect(result.messages.map((m) => m.files?.length ?? 0)).toEqual(
            shown.map((i) => (i === 3 ? 0 : HISTORY[i]!.files.length)),
          );
          expect(downloads).toEqual(download ? fetched : []);
          const paths = result.messages.flatMap((m) => m.files ?? []).filter((f) => f.path);
          expect(paths.length > 0).toBe(download && fetched.length > 0);
        });
      }
    }
  }

  test("a later message that is shown downloads the file of a hidden one", async () => {
    const hidden = {
      ts: "1700000002.000001",
      text: "hello",
      files: [file("F1", { mode: "hosted", url: true })],
    };
    const later = { ts: "1700000001.000001", text: "hello", files: [file("F1", {})] };
    const result = await searchMessagesInChannelsFallback(
      { api: async () => ({ messages: [hidden, later] }) } as unknown as SlackApiClient,
      {
        auth: AUTH,
        query: "hello",
        channels: ["C00000001"],
        limit: 10,
        maxContentChars: 100,
        contentType: "snippet",
        download: true,
      },
    );

    expect(result.messages.map((m) => [m.ts, m.files?.length])).toEqual([[later.ts, 1]]);
    expect(downloads).toEqual(["F1"]);
  });
});
