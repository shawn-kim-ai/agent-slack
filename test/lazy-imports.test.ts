import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function loadedPackages(args: string[], env: Record<string, string>): Promise<string[]> {
  const home = await mkdtemp(join(tmpdir(), "agent-slack-lazy-"));
  try {
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--preload",
        join(import.meta.dir, "fixtures/lazy-imports.ts"),
        join(import.meta.dir, "../src/index.ts"),
        ...args,
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          XDG_RUNTIME_DIR: home,
          AGENT_SLACK_NO_UPDATE_CHECK: "1",
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    const match = stderr.match(/LOADED=(.*)/);
    if (!match) {
      throw new Error(stderr);
    }
    return JSON.parse(match[1]!) as string[];
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const browser = {
  SLACK_TOKEN: "xoxc-fixture",
  SLACK_COOKIE_D: "fixture",
  SLACK_WORKSPACE_URL: "https://fixture.slack.com",
};
const messageGet = [
  "message",
  "get",
  "https://fixture.slack.com/archives/C00000001/p1700000000000001",
];

describe("heavy packages load on demand", () => {
  test("a browser-token command loads none of them", async () => {
    expect(await loadedPackages(messageGet, { ...browser, FIXTURE_TEXT: "plain" })).toEqual([]);
  });

  test("an emoji shortcode loads node-emoji only", async () => {
    expect(await loadedPackages(messageGet, { ...browser, FIXTURE_TEXT: ":rocket:" })).toEqual([
      "node-emoji",
    ]);
  });

  test("a standard token loads @slack/web-api", async () => {
    expect(await loadedPackages(["api", "auth.test"], { SLACK_TOKEN: "xoxb-fixture" })).toEqual([
      "@slack/web-api",
    ]);
  });
});
