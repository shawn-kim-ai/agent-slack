// Runs as macOS on any platform, with an in-memory keychain and a temporary home.
// loadCredentials reads every secret and is the reference: the narrow lookups must match it.
import { strict as assert } from "node:assert";
import { mock } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import type { Workspace } from "../../src/auth/schema.ts";

type Mode = "ok" | "locked" | "readfail" | "writefail" | "failfirst" | "failcookie";

const home = mkdtempSync(join(os.tmpdir(), "agent-slack-reads-"));
const keychain = new Map<string, string>();
let reads: string[] = [];
let mode: Mode = "ok";

mock.module("node:os", () => ({ ...os, platform: () => "darwin", homedir: () => home }));
mock.module("node:child_process", () => ({
  ...childProcess,
  execFileSync: (file: string, args: string[]) => {
    assert.equal(file, "security");
    const account = args[args.indexOf("-a") + 1]!;
    const isRead = args[0]!.startsWith("find-");
    if (isRead) {
      reads.push(account);
    }
    if (
      mode === "locked" ||
      (mode === "readfail" && isRead) ||
      (mode === "writefail" && !isRead) ||
      (mode === "failfirst" && isRead && reads.length === 1) ||
      // Only the first cookie read fails, after the token read worked.
      (mode === "failcookie" &&
        isRead &&
        account === "xoxd" &&
        reads.indexOf("xoxd") === reads.length - 1)
    ) {
      throw new Error(mode);
    }
    if (args[0]!.startsWith("add-")) {
      keychain.set(account, args.at(-1)!);
    } else if (args[0]!.startsWith("delete-")) {
      keychain.delete(account);
    }
    return keychain.get(account) ?? "";
  },
}));

delete process.env.SLACK_TOKEN;

const P = "__KEYCHAIN__";
const A = "https://a.slack.com";
const B = "https://b.slack.com";
const S = "https://s.slack.com";
const browser = (url: string, secrets: { token: string; cookie: string }): Workspace => ({
  workspace_url: url,
  workspace_name: `name-${new URL(url).host[0]}`,
  auth: { auth_type: "browser", xoxc_token: secrets.token, xoxd_cookie: secrets.cookie },
});
const standard = (token: string): Workspace => ({
  workspace_url: S,
  auth: { auth_type: "standard", token },
});
const sealedPair = { token: P, cookie: P };
const filePair = (n: string) => ({ token: `file-${n}`, cookie: "file-d" });
const sealed = [browser(A, sealedPair), browser(B, sealedPair), standard(P)];
const items: [string, string][] = [
  [`xoxc:${A}`, "xoxc-a"],
  [`xoxc:${B}`, "xoxc-b"],
  [`token:${S}`, "xoxb-s"],
  ["xoxd", "cookie"],
];
const seeds: Record<string, { workspaces: Workspace[]; keychain: [string, string][] }> = {
  sealed: { workspaces: sealed, keychain: items },
  plain: {
    workspaces: [browser(A, filePair("a")), browser(B, filePair("b")), standard("file-s")],
    keychain: [],
  },
  halfPlain: {
    workspaces: [browser(A, sealedPair), browser(B, filePair("b")), standard(P)],
    keychain: items,
  },
  missing: { workspaces: sealed, keychain: [] },
};

const dir = join(home, ".config", "agent-slack");
const file = join(dir, "credentials.json");
mkdirSync(dir, { recursive: true });

function reset(seed: string, next: Mode): void {
  writeFileSync(
    file,
    JSON.stringify({ version: 1, default_workspace_url: B, workspaces: seeds[seed]!.workspaces }),
  );
  keychain.clear();
  for (const [account, value] of seeds[seed]!.keychain) {
    keychain.set(account, value);
  }
  mode = next;
  reads = [];
}

function state(): { file: unknown; keychain: [string, string][] } {
  const { updated_at: _updated, ...stored } = JSON.parse(readFileSync(file, "utf8"));
  return { file: stored, keychain: [...keychain].sort() };
}

try {
  const store = await import("../../src/auth/store.ts");
  const { createCliContext } = await import("../../src/cli/context.ts");
  const context = createCliContext();
  const byUrl = (url: string) => async () =>
    (await store.loadCredentials()).workspaces.find((w) => w.workspace_url === url) ?? null;

  const lookups = {
    urlA: [() => store.resolveWorkspaceForUrl(`${A}/archives/C1`), byUrl(A)],
    urlStandard: [() => store.resolveWorkspaceForUrl(S), byUrl(S)],
    urlUnknown: [() => store.resolveWorkspaceForUrl("https://z.slack.com"), async () => null],
    default: [() => store.resolveDefaultWorkspace(), byUrl(B)],
    index: [
      () => store.loadWorkspaceIndex(),
      async () => {
        const creds = await store.loadCredentials();
        return {
          default_workspace_url: creds.default_workspace_url,
          workspaces: creds.workspaces.map(({ auth: _auth, ...info }) => info),
        };
      },
    ],
  } as const;

  const writers = {
    save: async () => store.saveCredentials(await store.loadCredentials()),
    copies: async () => {
      const creds = await store.loadCredentials();
      await store.saveCredentials(
        JSON.parse(
          JSON.stringify(structuredClone({ ...creds, workspaces: [...creds.workspaces] })),
        ),
      );
    },
    upsert: () => store.upsertWorkspace(browser(B, { token: "new-b", cookie: "new-d" })),
    upsertMany: () =>
      store.upsertWorkspaces([
        browser("https://c.slack.com", { token: "new-c", cookie: "new-d" }),
        standard("new-s"),
      ]),
    setDefault: () => store.setDefaultWorkspace(A),
    remove: () => store.removeWorkspace(B),
  };

  for (const seed of Object.keys(seeds)) {
    for (const failure of [
      "ok",
      "locked",
      "readfail",
      "writefail",
      "failfirst",
      "failcookie",
    ] as const) {
      const scenario = `${seed} ${failure}`;
      for (const [name, [narrow, reference]] of Object.entries(lookups)) {
        reset(seed, failure);
        const before = state();
        const actual = await narrow();
        assert.deepEqual(state(), before, `${scenario} ${name} wrote`);
        // A single failed read is absorbed by the fallback, so compare with a healthy load.
        const transient = failure === "failfirst" || failure === "failcookie";
        reset(seed, transient ? "ok" : failure);
        assert.deepEqual(actual, await reference(), `${scenario} ${name}`);
      }

      for (const [name, write] of Object.entries(writers)) {
        reset(seed, failure);
        const result = await write();
        const written = state();

        // Lookups before a write change nothing about what gets written.
        reset(seed, failure);
        mode = failure === "failfirst" || failure === "failcookie" ? "ok" : failure;
        for (const [narrow] of Object.values(lookups)) {
          await narrow();
        }
        mode = failure;
        reads = [];
        assert.deepEqual(await write(), result, `${scenario} ${name} result`);
        assert.deepEqual(state(), written, `${scenario} ${name} state`);

        assert(
          written.keychain.every(([, value]) => value !== P),
          `${scenario} ${name} stored a placeholder`,
        );
        const urls = (written.file as { workspaces: Workspace[] }).workspaces.map(
          (w) => w.workspace_url,
        );
        const kept = name === "remove" ? [A, S] : [A, B, S];
        assert(
          kept.every((url) => urls.includes(url)),
          `${scenario} ${name} dropped a workspace`,
        );
      }
    }
  }

  // A locked keychain hands the caller the same placeholders as loadCredentials does.
  reset("sealed", "locked");
  assert.deepEqual((await store.resolveDefaultWorkspace())?.auth, {
    auth_type: "browser",
    xoxc_token: P,
    xoxd_cookie: P,
  });

  const readsFor = async (work: () => Promise<unknown>) => {
    reset("sealed", "ok");
    await work();
    return [...reads].sort();
  };
  assert.deepEqual(
    await readsFor(async () => {
      await context.assertWorkspaceSpecifiedForChannelNames({
        workspaceUrl: "name-a",
        channels: ["#general"],
      });
      const { auth } = await context.getClientForWorkspace("name-a");
      assert.deepEqual(auth, {
        auth_type: "browser",
        xoxc_token: "xoxc-a",
        xoxd_cookie: "cookie",
      });
    }),
    [`xoxc:${A}`, "xoxd"],
  );
  assert.deepEqual(await readsFor(() => context.getClientForWorkspace("s.slack")), [`token:${S}`]);
} finally {
  rmSync(home, { recursive: true, force: true });
}
