import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { snappyCompress } from "hysnappy";
import { getFirefoxBaseDir } from "../src/auth/firefox-profile.ts";

const teams = [
  { name: "Example One", url: "https://example-one.slack.com/", token: "xoxc-test-token-one" },
  { name: "Example Two", url: "https://example-two.slack.com/", token: "xoxc-test-token-two" },
];
const config = JSON.stringify({ teams: { T1: teams[0], T2: teams[1] } });

const FIREFOX_MODULE = pathToFileURL(join(import.meta.dir, "../src/auth/firefox.ts")).href;

async function extractFixture(value: string | Uint8Array, compressionType: number) {
  const home = await mkdtemp(join(tmpdir(), "agent-slack-firefox-test-"));
  try {
    const appData = join(home, "AppData", "Roaming");
    const base = getFirefoxBaseDir({ env: { APPDATA: appData }, home });
    if (!base) {
      throw new Error("Firefox has no profile directory on this platform");
    }
    const profile = join(base, "fixture");
    const storage = join(profile, "storage", "default", "https+++app.slack.com", "ls");
    await mkdir(storage, { recursive: true });
    await writeFile(
      join(base, "profiles.ini"),
      "[Profile0]\nName=fixture\nIsRelative=1\nPath=fixture\nDefault=1\n",
    );
    const data = new Database(join(storage, "data.sqlite"));
    data.run("CREATE TABLE data (key TEXT, value BLOB, compression_type INTEGER)");
    data.run("INSERT INTO data VALUES (?, ?, ?)", ["localConfig_v2", value, compressionType]);
    data.close();
    const cookies = new Database(join(profile, "cookies.sqlite"));
    cookies.run("CREATE TABLE moz_cookies (host TEXT, name TEXT, value TEXT)");
    cookies.run("INSERT INTO moz_cookies VALUES ('.slack.com', 'd', 'xoxd-test-cookie')");
    cookies.close();

    // A child process, because the profile directory is resolved from the environment at startup.
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { extractFromFirefox } from ${JSON.stringify(FIREFOX_MODULE)};
        const result = await extractFromFirefox();
        console.log(JSON.stringify(result && { teams: result.teams, cookie_d: result.cookie_d }));`,
      ],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: appData },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    return JSON.parse(stdout) as unknown;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe("Firefox auth storage", () => {
  for (const [name, value, compressionType] of [
    ["uncompressed text", config, 0],
    ["uncompressed blob", Buffer.from(config), 0],
    ["Snappy-compressed blob", snappyCompress(Buffer.from(config)), 1],
  ] as const) {
    test(`extracts ${name}`, async () => {
      expect(await extractFixture(value, compressionType)).toEqual({
        teams,
        cookie_d: "xoxd-test-cookie",
      });
    });
  }

  test("does not parse corrupt compressed data as plaintext", async () => {
    expect(await extractFixture(Buffer.from(config), 1)).toBeNull();
  });

  for (const [name, value] of [
    ["no bytes", Buffer.alloc(0)],
    ["a truncated length", Buffer.from([0x80])],
    ["an unterminated length", Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80])],
    ["an oversized length", Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f])],
  ] as const) {
    test(`ignores compressed data with ${name}`, async () => {
      expect(await extractFixture(value, 1)).toBeNull();
    });
  }

  test("ignores unsupported compression types", async () => {
    expect(await extractFixture(Buffer.from(config), 2)).toBeNull();
  });
});
