import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseInlineElements } from "../src/slack/rich-text.ts";

const ATOMS = ["<", "<", ">", "|", "`", "*", "_", "~", ":", "[", "](", ")", "@", "#", "!", " "];
ATOMS.push("\n", "a", "U1234567", "C1234567", "here", "!subteam^S1", "https://x.io", "mailto:");

describe("parseInlineElements with unclosed <", () => {
  test("keeps the same output on 20,000 seeded strings", () => {
    let seed = 1;
    const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
    const hash = createHash("sha256");
    for (let i = 0; i < 20_000; i++) {
      let text = "";
      for (let length = next(30); length > 0; length--) {
        text += ATOMS[next(ATOMS.length)];
      }
      hash.update(JSON.stringify(parseInlineElements(text)));
    }
    // Recorded from the parser before the appended-`>` scan.
    expect(hash.digest("hex")).toBe(
      "24308c0c4641a0fd7c04a90a9257010099a9007d5ab246f5023fae0fef1c86f3",
    );
  });

  test("tries one start position for 40,000 characters of <", () => {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures/angle-scan.ts")]);
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });
});
