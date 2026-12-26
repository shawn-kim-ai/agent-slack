import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { downloadSlackFile } from "../src/slack/files.ts";
import type { SlackAuth } from "../src/slack/client.ts";

const AUTH: SlackAuth = { auth_type: "standard", token: "xoxb-test" };
const originalFetch = globalThis.fetch;
let dir: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(join(tmpdir(), "agent-slack-atomic-"));
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await fsp.rm(dir, { recursive: true, force: true });
});

const download = (url = "https://files.slack.com/a.bin") =>
  downloadSlackFile({ auth: AUTH, url, destDir: dir });

/** Streams "new"; `midway` runs after the temporary file is receiving data. */
function mockBody(midway: () => void = () => {}) {
  let pulls = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (pulls++ === 0) {
        controller.enqueue(new TextEncoder().encode("new"));
        return;
      }
      midway();
      controller.close();
    },
  });
  globalThis.fetch = (async () => new Response(body)) as unknown as typeof fetch;
}

describe("publishing a download", () => {
  test("replaces a target that appeared during the download", async () => {
    const path = join(dir, "a.bin");
    mockBody(() => writeFileSync(path, "other"));
    expect(await download()).toBe(path);
    expect(["new", "other"]).toContain(await fsp.readFile(path, "utf8"));
    expect(await fsp.readdir(dir)).toEqual(["a.bin"]);
  });

  test("succeeds when the target is held open", async () => {
    const path = join(dir, "a.bin");
    let fd: number | undefined;
    mockBody(() => {
      writeFileSync(path, "other");
      fd = openSync(path, "r");
    });
    try {
      expect(await download()).toBe(path);
    } finally {
      closeSync(fd!);
    }
    expect(["new", "other"]).toContain(await fsp.readFile(path, "utf8"));
    expect(await fsp.readdir(dir)).toEqual(["a.bin"]);
  });

  test("keeps the other file when rename is refused and the target exists", async () => {
    const path = join(dir, "a.bin");
    const rename = spyOn(fsp, "rename").mockRejectedValue(new Error("EPERM"));
    mockBody(() => writeFileSync(path, "other"));
    try {
      expect(await download()).toBe(path);
    } finally {
      rename.mockRestore();
    }
    expect(await fsp.readFile(path, "utf8")).toBe("other");
    expect(await fsp.readdir(dir)).toEqual(["a.bin"]);
  });

  test("writes the target directly when rename is refused", async () => {
    const rename = spyOn(fsp, "rename").mockRejectedValue(new Error("EPERM"));
    mockBody();
    try {
      await download();
      expect(rename).toHaveBeenCalled();
    } finally {
      rename.mockRestore();
    }
    expect(await fsp.readFile(join(dir, "a.bin"), "utf8")).toBe("new");
    expect(await fsp.readdir(dir)).toEqual(["a.bin"]);
  });
});

describe("temporary files", () => {
  test("removes only old files of a dead process with our name", async () => {
    const child = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" });
    await child.exited;
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const stale = `.agent-slack-${child.pid}-0000000a.part`;
    const recent = `.agent-slack-${child.pid}-0000000b.part`;
    const inUse = `.agent-slack-${process.pid}-0000000c.part`;
    const foreign = "video.part";
    for (const name of [stale, recent, inUse, foreign]) {
      await fsp.writeFile(join(dir, name), "x");
      if (name !== recent) {
        await fsp.utimes(join(dir, name), old, old);
      }
    }
    mockBody();
    await download();
    expect((await fsp.readdir(dir)).sort()).toEqual(["a.bin", foreign, inUse, recent].sort());
  });

  test("an exit mid-download keeps the exit code, even if cleanup fails", async () => {
    for (const blockCleanup of [false, true]) {
      const script = `
        import { mkdirSync, readdirSync, rmSync } from "node:fs";
        import { downloadSlackFile } from ${JSON.stringify(
          pathToFileURL(join(import.meta.dir, "../src/slack/files.ts")).href,
        )};
        const dir = ${JSON.stringify(dir)};
        let pulls = 0;
        globalThis.fetch = async () => new Response(new ReadableStream({
          async pull(c) {
            if (pulls++ === 0) return c.enqueue(new Uint8Array(8));
            let part;
            while (!(part = readdirSync(dir).find((n) => n.endsWith(".part")))) await Bun.sleep(5);
            if (${blockCleanup}) {
              // A directory in its place makes the exit handler's removal fail.
              rmSync(dir + "/" + part);
              mkdirSync(dir + "/" + part);
            }
            process.exit(124);
          },
        }));
        await downloadSlackFile({ auth: { auth_type: "standard", token: "x" },
          url: "https://files.slack.com/b.bin", destDir: dir });
      `;
      const child = Bun.spawn([process.execPath, "-e", script], { stderr: "pipe" });
      expect(await new Response(child.stderr).text()).toBe("");
      expect(await child.exited).toBe(124);
      expect((await fsp.readdir(dir)).length).toBe(blockCleanup ? 1 : 0);
    }
  });

  test("a response cut short of Content-Length publishes nothing", async () => {
    for (const promised of [100, 20 * 1024 * 1024]) {
      const server = createServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", () =>
          socket.end(
            `HTTP/1.1 200 OK\r\ncontent-length: ${promised}\r\nconnection: close\r\n\r\nabc`,
          ),
        );
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const { port } = server.address() as { port: number };
      try {
        await expect(download(`http://127.0.0.1:${port}/a.bin`)).rejects.toThrow(
          /Failed to read download response body|Network error/,
        );
      } finally {
        server.close();
      }
      expect(await fsp.readdir(dir)).toEqual([]);
    }
  });
});
