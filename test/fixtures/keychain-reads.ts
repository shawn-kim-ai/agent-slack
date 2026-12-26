// Runs as macOS on any platform, with an in-memory keychain and a temporary home.
import { strict as assert } from "node:assert";
import { mock } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(os.tmpdir(), "agent-slack-reads-"));
const keychain = new Map<string, string>();
let reads: string[] = [];
let locked = false;

mock.module("node:os", () => ({ ...os, platform: () => "darwin", homedir: () => home }));
mock.module("node:child_process", () => ({
  ...childProcess,
  execFileSync: (file: string, args: string[]) => {
    assert.equal(file, "security");
    const account = args[args.indexOf("-a") + 1]!;
    if (args[0]!.startsWith("find-")) {
      reads.push(account);
    }
    if (locked) {
      throw new Error("locked");
    }
    if (args[0]!.startsWith("add-")) {
      keychain.set(account, args.at(-1)!);
    }
    return keychain.get(account) ?? "";
  },
}));

delete process.env.SLACK_TOKEN;

const urls = ["https://a.slack.com", "https://b.slack.com", "https://c.slack.com"];
const standardUrl = "https://s.slack.com";
keychain.set("xoxd", "cookie");
keychain.set(`token:${standardUrl}`, "xoxb");
for (const url of urls) {
  keychain.set(`xoxc:${url}`, `xoxc ${url}`);
}

const file = join(home, ".config", "agent-slack", "credentials.json");
const stored = [
  ...urls.map((url) => ({
    workspace_url: url,
    auth: { auth_type: "browser", xoxc_token: "__KEYCHAIN__", xoxd_cookie: "__KEYCHAIN__" },
  })),
  { workspace_url: standardUrl, auth: { auth_type: "standard", token: "__KEYCHAIN__" } },
];
mkdirSync(join(home, ".config", "agent-slack"), { recursive: true });
writeFileSync(file, JSON.stringify({ version: 1, workspaces: stored }));

try {
  const store = await import("../../src/auth/store.ts");
  const { createCliContext } = await import("../../src/cli/context.ts");
  const context = createCliContext();
  const readsFor = async (work: () => Promise<unknown>) => {
    reads = [];
    await work();
    return [...reads].sort();
  };

  // A channel name plus --workspace checks ambiguity, matches the selector, then reads one secret set.
  assert.deepEqual(
    await readsFor(async () => {
      await context.assertWorkspaceSpecifiedForChannelNames({
        workspaceUrl: "b.slack",
        channels: ["#general"],
      });
      const { auth } = await context.getClientForWorkspace("b.slack");
      assert.deepEqual(auth, {
        auth_type: "browser",
        xoxc_token: `xoxc ${urls[1]}`,
        xoxd_cookie: "cookie",
      });
    }),
    ["xoxc:https://b.slack.com", "xoxd"],
  );
  assert.deepEqual(await readsFor(() => context.getClientForWorkspace("s.slack")), [
    `token:${standardUrl}`,
  ]);
  assert.deepEqual(
    await readsFor(() => store.loadCredentials()),
    [`token:${standardUrl}`, ...urls.map((url) => `xoxc:${url}`), "xoxd"].sort(),
  );

  // A locked keychain must not turn placeholders into stored secrets or drop workspaces.
  const before = [...keychain];
  locked = true;
  await store.setDefaultWorkspace(urls[1]!);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).workspaces, stored);
  assert.deepEqual([...keychain], before);
} finally {
  rmSync(home, { recursive: true, force: true });
}
