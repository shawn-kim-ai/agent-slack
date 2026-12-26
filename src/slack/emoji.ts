import type * as NodeEmoji from "node-emoji";

// require() keeps callers synchronous while loading only when an emoji needs converting.
const nodeEmoji = () => require("node-emoji") as typeof NodeEmoji;

export function slackEmojiShortcodesToUnicode(text: string): string {
  if (!text || !text.includes(":")) {
    return text || "";
  }
  // Prefer Slack-style emoji shortcodes (node-emoji) since Slack uses names
  // that don't always match other shortcode sets.
  return nodeEmoji().emojify(text);
}

export function normalizeSlackReactionName(input: string): string {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) {
    throw new Error("Emoji is empty");
  }

  // Accept :rocket:
  const shortcodeMatch = trimmed.match(/^:([^:\s]+):$/);
  if (shortcodeMatch) {
    return shortcodeMatch[1]!;
  }

  // Accept already-normalized names (rocket, +1, white_check_mark, etc.)
  if (/^[A-Za-z0-9_+-]+$/.test(trimmed)) {
    return trimmed;
  }

  // Accept unicode emoji (🚀). Convert to :rocket: then strip colons.
  const viaNodeEmoji = nodeEmoji().which(trimmed);
  if (viaNodeEmoji) {
    return viaNodeEmoji;
  }

  throw new Error(
    `Unsupported emoji format: ${JSON.stringify(input)} (use :emoji: or unicode emoji)`,
  );
}
