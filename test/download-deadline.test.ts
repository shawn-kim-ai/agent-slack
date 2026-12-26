import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadMessageFiles } from "../src/cli/message-file-downloads.ts";
import { setDownloadDeadline } from "../src/slack/files.ts";

const originalFetch = globalThis.fetch;
const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;

// A response whose body sends one chunk and then stalls until the request is aborted.
function stalled(signal: AbortSignal): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(8));
        signal.addEventListener("abort", () => controller.error(signal.reason));
      },
    }),
    { headers: { "content-type": "video/mp4" } },
  );
}

describe("download deadline", () => {
  let dir: string | undefined;

  afterEach(async () => {
    setDownloadDeadline(undefined);
    globalThis.fetch = originalFetch;
    if (originalRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR;
    } else {
      process.env.XDG_RUNTIME_DIR = originalRuntimeDir;
    }
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("keeps finished files and reports unfinished ones as failed downloads", async () => {
    dir = await mkdtemp(join(tmpdir(), "agent-slack-deadline-"));
    process.env.XDG_RUNTIME_DIR = dir;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/fast")) {
        return new Response("ok", { headers: { "content-type": "text/plain" } });
      }
      init.signal!.throwIfAborted();
      return stalled(init.signal!);
    }) as unknown as typeof fetch;
    const warn = spyOn(console, "error").mockImplementation(() => {});
    const file = (id: string, path: string, mode?: string) => ({
      id,
      mode,
      url_private_download: `https://files.slack.com/${path}`,
    });

    setDownloadDeadline(100);
    const result = await downloadMessageFiles({
      auth: { auth_type: "standard", token: "xoxb-test" },
      messages: [
        {
          channel_id: "C12345678",
          ts: "1.000001",
          text: "",
          markdown: "",
          files: [
            file("F1", "fast"),
            file("F2", "slow"),
            file("F3", "later"),
            file("F4", "canvas", "canvas"),
          ],
        },
      ],
    });
    warn.mockRestore();

    expect(result.F1).toMatchObject({ ok: true });
    for (const id of ["F2", "F3", "F4"]) {
      const entry = result[id]!;
      expect(entry).toMatchObject({ ok: false });
      expect(await readFile(entry.path!, "utf8")).toContain("command timeout");
    }
  });
});
