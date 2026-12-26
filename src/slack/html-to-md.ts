import type TurndownService from "turndown";
import type * as TurndownGfm from "turndown-plugin-gfm";

export function htmlToMarkdown(html: string): string {
  // require() keeps this synchronous while loading only when HTML is converted.
  const Turndown = require("turndown") as typeof TurndownService;
  const { gfm } = require("turndown-plugin-gfm") as typeof TurndownGfm;
  const service = new Turndown({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
  });

  service.use(gfm);

  // Keep line breaks from <br>
  service.addRule("br", {
    filter: "br",
    replacement: () => "\n",
  });

  // Slack exports sometimes wrap content in <main> / <article>.
  // Turndown handles full documents fine, but prefer the primary content node.
  const extracted =
    extractTag(html, "main") ?? extractTag(html, "article") ?? extractTag(html, "body") ?? html;

  return service.turndown(extracted);
}

function extractTag(html: string, tag: string): string | null {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = html.match(re);
  return m ? m[1]! : null;
}
