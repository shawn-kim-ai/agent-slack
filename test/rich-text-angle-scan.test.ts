import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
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

  // Counted, not timed: one match that covers the input means one start position was tried.
  test("tries one start position for 40,000 characters of <", () => {
    const text = "<".repeat(40_000);
    const exec = spyOn(RegExp.prototype, "exec");
    try {
      expect(parseInlineElements(text)).toEqual([{ type: "text", text }]);
      const scans = exec.mock.results
        .map((result) => result.value as RegExpExecArray | null)
        .filter((match) => match?.input.startsWith(text) !== false);
      expect(scans.map((match) => match && [match.index, match[0].length])).toEqual([
        [0, text.length + 1],
        null,
      ]);
    } finally {
      exec.mockRestore();
    }
  });
});
