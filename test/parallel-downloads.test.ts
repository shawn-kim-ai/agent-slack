import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { downloadMessageFiles } from "../src/cli/message-file-downloads.ts";
import type { SlackApiClient, SlackAuth } from "../src/slack/client.ts";
import { enrichFiles } from "../src/slack/message-api-parsing.ts";
import { searchFilesViaSearchApi } from "../src/slack/search-files.ts";

const AUTH: SlackAuth = { auth_type: "standard", token: "xoxb-test" };
const originalFetch = globalThis.fetch;
const originalXdg = process.env.XDG_RUNTIME_DIR;

const fileFor = (id: string) => ({
  id,
  name: `${id}.txt`,
  mimetype: "text/plain",
  filetype: "text",
  mode: "snippet",
  url_private_download: `https://files.slack.com/${id}`,
});
const messageFor = (id: string) => ({
  channel_id: "C1",
  ts: "1.000001",
  text: "",
  markdown: "",
  files: [fileFor(id)],
});
const ids = (count: number) => Array.from({ length: count }, (_, i) => `F${i}`);

/** Later requests answer first, so completion order is the reverse of request order. */
function mockDownloads(reply: (id: string, attempt: number) => number | "drop") {
  const calls: string[] = [];
  const stats = { calls, peak: 0 };
  let inFlight = 0;
  globalThis.fetch = (async (url: string) => {
    const id = basename(url);
    calls.push(id);
    const attempt = calls.filter((c) => c === id).length;
    stats.peak = Math.max(stats.peak, ++inFlight);
    await Bun.sleep(Math.max(1, 30 - calls.length));
    inFlight--;
    const status = reply(id, attempt);
    if (status === "drop") {
      throw new Error("socket closed");
    }
    return new Response("ok", { status, headers: { "content-type": "text/plain" } });
  }) as unknown as typeof fetch;
  return stats;
}

describe("parallel file downloads", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agent-slack-test-"));
    process.env.XDG_RUNTIME_DIR = tempDir;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalXdg === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalXdg;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  test("overlaps message downloads, fetches each id once and warns in message order", async () => {
    const stats = mockDownloads((id) => (id === "F2" || id === "F5" ? 404 : 200));
    const errors = spyOn(console, "error").mockImplementation(() => {});

    await downloadMessageFiles({
      auth: AUTH,
      messages: [...ids(25), "F1"].map(messageFor),
    });

    expect(stats.peak).toBe(10);
    expect(stats.calls).toHaveLength(25);
    expect(errors.mock.calls.map((c) => String(c[0]).slice(0, 25))).toEqual([
      "Warning: skipping file F2",
      "Warning: skipping file F5",
    ]);
    errors.mockRestore();
  });

  test("retries a dropped connection once", async () => {
    const stats = mockDownloads((_id, attempt) => (attempt === 1 ? "drop" : 200));

    const result = await downloadMessageFiles({ auth: AUTH, messages: [messageFor("F1")] });

    expect(result.F1?.ok).toBe(true);
    expect(stats.calls).toHaveLength(2);
  });

  test("search files fetches no more than --limit needs and replaces failures", async () => {
    const stats = mockDownloads((id) => (id === "F1" ? 404 : 200));
    const warnings = spyOn(console, "warn").mockImplementation(() => {});

    const found = await searchFilesViaSearchApi({} as SlackApiClient, {
      auth: AUTH,
      slack_query: "",
      limit: 4,
      contentType: "any",
      rawMatches: ["F0", "F1", "F0", "F2", "F3", "F4"].map(fileFor),
    });

    expect(found.map((f) => basename(f.path))).toEqual(["F0.txt", "F0.txt", "F2.txt", "F3.txt"]);
    expect([...stats.calls].sort()).toEqual(["F0", "F1", "F2", "F3"]);
    expect(stats.peak).toBeGreaterThan(1);
    warnings.mockRestore();
  });

  test("asks files.info only when output or download needs it", async () => {
    const asked: unknown[] = [];
    const client = {
      api: async (_method: string, params: Record<string, unknown>) => {
        asked.push(params.file);
        return { file: {} };
      },
    } as unknown as SlackApiClient;

    await enrichFiles(client, [
      fileFor("F1"),
      { ...fileFor("F2"), url_private_download: undefined },
      { ...fileFor("F3"), filetype: undefined },
    ]);

    expect(asked).toEqual(["F2", "F3"]);
  });
});
