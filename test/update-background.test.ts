import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("commands never fetch; one detached refresh feeds the next run's notice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agent-slack-update-"));
  const log = join(dir, "fetches");
  const preload = join(dir, "preload.js");
  await writeFile(
    preload,
    `globalThis.fetch = async () => {
      require("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv.at(-1) + "\\n");
      return Response.json({ tag_name: "v999.0.0" });
    };`,
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_RUNTIME_DIR: dir,
  };
  delete env.AGENT_SLACK_NO_UPDATE_CHECK;
  const run = async (extra: Record<string, string> = {}) => {
    const proc = Bun.spawn(
      [process.execPath, "--no-env-file", "--preload", preload, "src/index.ts", "auth", "whoami"],
      { env: { ...env, ...extra }, stdout: "ignore", stderr: "pipe" },
    );
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    return stderr;
  };

  try {
    await run({ AGENT_SLACK_NO_UPDATE_CHECK: "1" });
    await Promise.all(Array.from({ length: 5 }, () => run()));
    const cache = join(dir, "agent-slack", "update-check.json");
    for (let i = 0; i < 200 && !existsSync(cache); i++) {
      await Bun.sleep(50);
    }
    expect(await readFile(log, "utf8")).toBe("update-refresh\n");
    expect(await run()).toContain("→ 999.0.0.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
