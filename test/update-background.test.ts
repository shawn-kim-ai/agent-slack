import { expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a finished command aborts a hung update check and does not retry at once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-slack-update-"));
  const log = join(dir, "fetches");
  const cache = join(dir, "agent-slack", "update-check.json");
  const preload = join(dir, "preload.js");
  // The interval stands in for an open socket, which keeps the process alive.
  await writeFile(
    preload,
    `const log = (line) => require("node:fs").appendFileSync(${JSON.stringify(log)}, line + "\\n");
    globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
      log("fetch");
      const socket = setInterval(() => {}, 1000);
      const reply = process.env.FAKE_REPLY && setTimeout(() => {
        clearInterval(socket);
        resolve(Response.json({ tag_name: process.env.FAKE_REPLY }));
      }, 50);
      signal.addEventListener("abort", () => {
        clearInterval(socket);
        clearTimeout(reply);
        log(signal.reason.name);
        reject(signal.reason);
      });
    });`,
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_RUNTIME_DIR: dir,
  };
  delete env.AGENT_SLACK_NO_UPDATE_CHECK;
  const run = async (reply = "") => {
    const proc = Bun.spawn(
      [process.execPath, "--no-env-file", "--preload", preload, "src/index.ts", "auth", "whoami"],
      { env: { ...env, FAKE_REPLY: reply }, stdout: "ignore", stderr: "pipe" },
    );
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    return stderr;
  };
  const readCache = async () => JSON.parse(await readFile(cache, "utf8"));

  try {
    await mkdir(join(dir, "agent-slack"));
    await writeFile(cache, JSON.stringify({ latest_version: "998.0.0", checked_at: 1 }));

    // Hung: AbortError is the grace period; TimeoutError would be the 5s limit.
    expect(await run()).toContain("→ 998.0.0.");
    expect(await readFile(log, "utf8")).toBe("fetch\nAbortError\n");
    expect(await readCache()).toMatchObject({ latest_version: "998.0.0", checked_at: 1 });

    await run();
    expect(await readFile(log, "utf8")).toBe("fetch\nAbortError\n");

    // An hour later, a reply inside the grace period reaches the same run.
    await writeFile(cache, JSON.stringify({ ...(await readCache()), attempted_at: 1 }));
    expect(await run("v999.0.0")).toContain("→ 999.0.0.");
    expect((await readCache()).latest_version).toBe("999.0.0");

    // A cache that cannot be written must not stop the check.
    await writeFile(cache, JSON.stringify({ latest_version: "1.0.0", checked_at: 1 }));
    await chmod(cache, 0o444);
    expect(await run("v997.0.0")).toContain("→ 997.0.0.");
    await chmod(cache, 0o644);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
