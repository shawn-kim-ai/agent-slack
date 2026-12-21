/**
 * Rich-text block rendering helpers extracted from render.ts.
 */

import { isRecord } from "../lib/object-type-guards.ts";

const ENCODED_ID_PATTERN = /^[A-Z0-9]+$/;
const SAFE_URL_PATTERN = /^https:\/\/[^\s<>|]+$/;

function getString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isSafeEncodedId(value: string): boolean {
  return ENCODED_ID_PATTERN.test(value);
}

export function escapeMrkdwnAngles(text: string): string {
  return text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeMrkdwnEntities(text: string): string {
  return escapeMrkdwnAngles(text.replace(/&/g, "&amp;"));
}

export function extractMrkdwnFromRichTextBlock(
  block: unknown,
  options: { escapeEntities?: boolean } = {},
): string {
  const plain = options.escapeEntities ? escapeMrkdwnEntities : (text: string) => text;
  if (!isRecord(block)) {
    return "";
  }
  const elements = Array.isArray(block.elements) ? block.elements : [];
  const out: { isList: boolean; isTopLevelRestart: boolean; text: string }[] = [];
  for (const el of elements) {
    const txt = extractMrkdwnFromRichTextElement(el, plain);
    if (txt.trim()) {
      out.push({
        isList: isRecord(el) && el.type === "rich_text_list",
        isTopLevelRestart: isTopLevelOrderedRestart(el),
        text: txt,
      });
    }
  }
  return out
    .map(({ text, isTopLevelRestart }, index) => {
      if (index === 0) {
        return text;
      }
      const previous = out[index - 1]!;
      const joinLists = previous.isList && out[index]!.isList && !isTopLevelRestart;
      return `${joinLists ? "\n" : "\n\n"}${text}`;
    })
    .join("");
}

function isTopLevelOrderedRestart(el: unknown): boolean {
  if (!isRecord(el) || el.type !== "rich_text_list" || el.style !== "ordered") {
    return false;
  }
  const indent =
    typeof el.indent === "number" && Number.isInteger(el.indent) ? Math.max(0, el.indent) : 0;
  if (indent !== 0) {
    return false;
  }
  return !(typeof el.offset === "number" && Number.isFinite(el.offset) && el.offset > 0);
}

function extractMrkdwnFromRichTextElement(el: unknown, plain: (text: string) => string): string {
  if (!isRecord(el)) {
    return "";
  }
  const t = getString(el.type);

  if (t === "rich_text_section") {
    const parts: string[] = [];
    for (const child of Array.isArray(el.elements) ? el.elements : []) {
      parts.push(extractMrkdwnFromRichTextElement(child, plain));
    }
    return parts.join("");
  }

  if (t === "rich_text_preformatted") {
    const parts: string[] = [];
    for (const child of Array.isArray(el.elements) ? el.elements : []) {
      parts.push(extractMrkdwnFromRichTextElement(child, plain));
    }
    const text = parts.join("");
    return text ? `\`\`\`${text}\`\`\`` : "";
  }

  if (t === "rich_text_quote") {
    const parts: string[] = [];
    for (const child of Array.isArray(el.elements) ? el.elements : []) {
      parts.push(extractMrkdwnFromRichTextElement(child, plain));
    }
    const text = parts.join("").trim();
    if (!text) {
      return "";
    }
    return text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
  }

  if (t === "rich_text_list") {
    const style = typeof el.style === "string" ? el.style : "bullet";
    const items: string[] = [];
    const itemEls = Array.isArray(el.elements) ? el.elements : [];
    const indent =
      typeof el.indent === "number" && Number.isInteger(el.indent) ? Math.max(0, el.indent) : 0;
    const indentation = "  ".repeat(indent);
    let num = typeof el.offset === "number" && Number.isFinite(el.offset) ? el.offset : 0;
    for (const item of itemEls) {
      const txt = extractMrkdwnFromRichTextElement(item, plain).trim();
      if (!txt) {
        continue;
      }
      num++;
      const prefix = style === "ordered" ? `${num}. ` : "- ";
      items.push(`${indentation}${prefix}${txt}`);
    }
    return items.join("\n");
  }

  if (t === "text") {
    const raw = plain(getString(el.text));
    const style = isRecord(el.style) ? el.style : null;
    if (!style) {
      return raw;
    }
    let text = raw;
    if (style.code) {
      text = `\`${text}\``;
    }
    if (style.bold) {
      text = `*${text}*`;
    }
    if (style.italic) {
      text = `_${text}_`;
    }
    if (style.strike) {
      text = `~${text}~`;
    }
    return text;
  }

  if (t === "link") {
    const url = plain(getString(el.url));
    const text = plain(getString(el.text));
    if (!url) {
      return text;
    }
    if (
      (!text || text === url) &&
      isRecord(el.style) &&
      el.style.bold &&
      /^https?:\/\//i.test(url)
    ) {
      return `*${url}*`;
    }
    return text ? `<${url}|${text}>` : url;
  }

  if (t === "emoji") {
    const name = getString(el.name);
    return name ? `:${name}:` : "";
  }

  if (t === "user") {
    const userId = getString(el.user_id);
    return isSafeEncodedId(userId) ? `<@${userId}>` : "";
  }

  if (t === "channel") {
    const channelId = getString(el.channel_id);
    return isSafeEncodedId(channelId) ? `<#${channelId}>` : "";
  }

  if (t === "usergroup") {
    const usergroupId = getString(el.usergroup_id);
    return isSafeEncodedId(usergroupId) ? `<!subteam^${usergroupId}>` : "";
  }

  if (t === "broadcast") {
    const range = getString(el.range);
    return range === "here" || range === "channel" || range === "everyone" ? `<!${range}>` : "";
  }

  // A pasted Slack message permalink.
  if (t === "message_mention") {
    const url = getString(el.url);
    return SAFE_URL_PATTERN.test(url) ? `<${plain(url)}>` : "";
  }

  return "";
}
