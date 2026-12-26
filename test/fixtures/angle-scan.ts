// Runs in its own process: replacing RegExp.prototype.exec slows every later regex in the process.
import { strict as assert } from "node:assert";
import { parseInlineElements } from "../../src/slack/rich-text.ts";

const text = "<".repeat(40_000);
const scans: ([number, number] | null)[] = [];
const { exec } = RegExp.prototype;
RegExp.prototype.exec = function (input) {
  const match = exec.call(this, input);
  if (input.startsWith(text)) {
    scans.push(match && [match.index, match[0].length]);
  }
  return match;
};

assert.deepEqual(parseInlineElements(text), [{ type: "text", text }]);
// Counted, not timed: one match that covers the input means one start position was tried.
assert.deepEqual(scans, [[0, text.length + 1], null]);
