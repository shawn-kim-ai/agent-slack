import { describe, expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const root = join(import.meta.dir, "..");

/** Run the real release script with a fake bun that only records its build arguments. */
async function releaseBuild(bunVersion: string) {
  const dir = await mkdtemp(join(tmpdir(), "agent-slack-release-"));
  try {
    await mkdir(join(dir, "scripts"));
    await mkdir(join(dir, "bin"));
    await copyFile(join(root, "package.json"), join(dir, "package.json"));
    const script = join(dir, "scripts/build-release-assets.sh");
    await copyFile(join(root, "scripts/build-release-assets.sh"), script);
    const fakes = {
      bun: `#!/bin/sh
if [ "$1" = --version ]; then echo ${bunVersion}; exit; fi
echo "$*" >> "${dir}/builds"
for a; do case "$a" in --outfile=*) : > "\${a#--outfile=}" ;; esac; done
`,
      codesign: "#!/bin/sh\n",
    };
    for (const [name, body] of Object.entries(fakes)) {
      await writeFile(join(dir, "bin", name), body);
      await chmod(join(dir, "bin", name), 0o755);
    }
    const proc = Bun.spawn(["sh", script], {
      env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` },
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;
    const builds = (await readFile(join(dir, "builds"), "utf8")).trim().split("\n");
    const targets = builds.map((line) => line.match(/--target=(\S+)/)![1]!);
    const bytecode = targets.filter((_, i) => builds[i]!.includes("--bytecode --format=esm"));
    return { exitCode, stderr, targets, bytecode };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The release script is POSIX sh and only runs on Linux and macOS.
describe.skipIf(process.platform === "win32")("release build bytecode", () => {
  test("adds bytecode only to targets that have been run", async () => {
    const result = await releaseBuild("1.4.5");
    expect(result.exitCode).toBe(0);
    expect(result.targets).toHaveLength(8);
    expect(result.bytecode).toEqual([
      "bun-darwin-arm64",
      "bun-linux-x64",
      "bun-linux-x64-musl",
      "bun-linux-arm64",
      "bun-linux-arm64-musl",
      "bun-windows-x64",
    ]);
  });

  test("an older Bun builds every target without bytecode and warns", async () => {
    const result = await releaseBuild("1.4.0");
    expect(result.exitCode).toBe(0);
    expect(result.targets).toHaveLength(8);
    expect(result.bytecode).toEqual([]);
    expect(result.stderr).toContain("building without bytecode");
  });
});
