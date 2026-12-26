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
  size: 1000,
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

    expect(stats.peak).toBe(5);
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

  for (const limit of [1, 3, 6]) {
    for (const refusal of [429, "drop"] as const) {
      test(`a server that allows ${limit} at once (${refusal}) gives the serial result`, async () => {
        let inFlight = 0;
        globalThis.fetch = (async (url: string) => {
          const refused = ++inFlight > limit;
          await Bun.sleep(refused ? 1 : 5);
          inFlight--;
          if (refused && refusal === "drop") {
            throw new Error("connection refused");
          }
          const status = refused ? 429 : basename(url) === "F2" ? 404 : 200;
          const headers = { "content-type": "text/plain", "Retry-After": "1" };
          return new Response("ok", { status, headers });
        }) as unknown as typeof fetch;
        const errors = spyOn(console, "error").mockImplementation(() => {});
        const warnings = spyOn(console, "warn").mockImplementation(() => {});

        const result = await downloadMessageFiles({
          auth: AUTH,
          messages: ids(20).map(messageFor),
        });
        const found = await searchFilesViaSearchApi({} as SlackApiClient, {
          auth: AUTH,
          slack_query: "",
          limit: 20,
          contentType: "any",
          rawMatches: ids(30)
            .map((id) => `S${id}`)
            .map(fileFor),
        });

        expect(ids(20).filter((id) => !result[id]!.ok)).toEqual(["F2"]);
        expect(found.map((f) => basename(f.path))).toEqual(ids(20).map((id) => `S${id}.txt`));
        expect(errors.mock.calls).toHaveLength(1);
        expect(warnings.mock.calls).toHaveLength(0);
        errors.mockRestore();
        warnings.mockRestore();
      });
    }
  }

  test("waits for Retry-After when the user allows that wait", async () => {
    const times: number[] = [];
    globalThis.fetch = (async () => {
      times.push(Date.now());
      const status = times.length === 1 ? 429 : 200;
      const headers = { "content-type": "text/plain", "Retry-After": "1" };
      return new Response("ok", { status, headers });
    }) as unknown as typeof fetch;
    process.env.AGENT_SLACK_RATE_LIMIT_MAX_WAIT_MS = "1000";
    try {
      const result = await downloadMessageFiles({ auth: AUTH, messages: [messageFor("F1")] });
      expect(result.F1?.ok).toBe(true);
      expect(times[1]! - times[0]!).toBeGreaterThan(900);
    } finally {
      delete process.env.AGENT_SLACK_RATE_LIMIT_MAX_WAIT_MS;
    }
  });

  /** Allows `perWindow` downloads in each window of one second. */
  function mockWindow(perWindow: number, retryAfter?: number) {
    let windowStart = 0;
    let used = 0;
    const stats = { calls: 0 };
    globalThis.fetch = (async () => {
      stats.calls++;
      await Bun.sleep(5);
      if (Date.now() - windowStart >= 1000) {
        windowStart = Date.now();
        used = 0;
      }
      const status = ++used > perWindow ? 429 : 200;
      const headers = { "content-type": "text/plain", "Retry-After": String(retryAfter ?? 1) };
      return new Response("ok", { status, headers });
    }) as unknown as typeof fetch;
    return stats;
  }

  test("does not wait when the remaining downloads would then pass the watchdog", async () => {
    process.env.AGENT_SLACK_COMMAND_TIMEOUT_MS = String(Math.ceil(process.uptime() * 1000) + 3000);
    const stats = mockWindow(8);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await downloadMessageFiles({ auth: AUTH, messages: ids(100).map(messageFor) });
      expect(Object.values(result).filter((r) => r.ok)).toHaveLength(8);
      // Refused files are asked for once, plus at most one retry for those that overlapped.
      expect(stats.calls).toBeLessThanOrEqual(105);
    } finally {
      errors.mockRestore();
      delete process.env.AGENT_SLACK_COMMAND_TIMEOUT_MS;
    }
  });

  for (const [name, env, retryAfter, ok] of [
    ["waits out a short window that parallel downloads hit", undefined, undefined, 20],
    ["does not wait longer than 10 seconds", undefined, 11, 8],
    ["keeps a wait limit that the user set", "0", undefined, 8],
  ] as const) {
    test(
      name,
      async () => {
        // The test runner has been up longer than a real command.
        process.env.AGENT_SLACK_COMMAND_TIMEOUT_MS = "100000000";
        if (env !== undefined) {
          process.env.AGENT_SLACK_RATE_LIMIT_MAX_WAIT_MS = env;
        }
        mockWindow(8, retryAfter);
        const errors = spyOn(console, "error").mockImplementation(() => {});
        try {
          const result = await downloadMessageFiles({
            auth: AUTH,
            messages: ids(20).map(messageFor),
          });
          expect(Object.values(result).filter((r) => r.ok)).toHaveLength(ok);
        } finally {
          errors.mockRestore();
          delete process.env.AGENT_SLACK_COMMAND_TIMEOUT_MS;
          delete process.env.AGENT_SLACK_RATE_LIMIT_MAX_WAIT_MS;
        }
      },
      15_000,
    );
  }

  test("runs large files and files of unknown size one at a time", async () => {
    for (const size of [5 * 1024 * 1024, undefined]) {
      const stats = mockDownloads(() => 200);
      await downloadMessageFiles({
        auth: AUTH,
        messages: ids(3).map((id) => ({
          ...messageFor(id),
          files: [{ ...fileFor(`${id}-${size}`), size }],
        })),
      });
      expect(stats.peak).toBe(1);
    }
  });

  test("reports an unexpected error only after active downloads settle", async () => {
    let inFlight = 0;
    let started = 0;
    globalThis.fetch = (async (url: string) => {
      started++;
      inFlight++;
      await Bun.sleep(basename(url).length > 100 ? 1 : 30);
      inFlight--;
      return new Response("ok", { headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;

    // A name too long for the file system makes the write fail.
    const messages = ["F".repeat(300), ...ids(20)].map(messageFor);
    await expect(downloadMessageFiles({ auth: AUTH, messages })).rejects.toThrow();

    expect(inFlight).toBe(0);
    expect(started).toBe(5);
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
