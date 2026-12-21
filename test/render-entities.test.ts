import { describe, expect, test } from "bun:test";
import { renderSlackMessageContent } from "../src/slack/render.ts";

describe("renderSlackMessageContent", () => {
  test("preserves header literals alongside mrkdwn and deduplicates equivalent fallback text", () => {
    const text = "R&D &lt;sha&gt; <@U123>";
    const header = { type: "header", text: { type: "plain_text", text } };
    expect(renderSlackMessageContent({ blocks: [header] })).toBe(text);
    expect(
      renderSlackMessageContent({
        blocks: [header],
        text: "R&amp;D &amp;lt;sha&amp;gt; &lt;@U123&gt;",
      }),
    ).toBe(text);
    const section = { type: "section", text: { type: "mrkdwn", text: "&lt;sha&gt; <@U123>" } };
    expect(renderSlackMessageContent({ blocks: [header, section] })).toBe(`${text}\n\n<sha> @U123`);
  });

  test("preserves literal entities in bold URLs, buttons and image descriptions", () => {
    const url = "https://example.com/?a=1&amp;b=2";
    const button = { type: "button", text: { type: "plain_text", text: "A &amp; B" }, url };
    const blocks = [
      {
        type: "rich_text",
        elements: [
          { type: "rich_text_section", elements: [{ type: "link", url, style: { bold: true } }] },
        ],
      },
      { type: "section", accessory: button },
      { type: "actions", elements: [button] },
      { type: "image", alt_text: "&lt;alt&gt;", image_url: url },
    ];
    expect(renderSlackMessageContent({ blocks })).toBe(
      [`*${url}*`, `A &amp; B: ${url}`, `A &amp; B: ${url}`, `&lt;alt&gt;: ${url}`].join("\n\n"),
    );
  });

  test("preserves literal HTML entities in rich_text text elements", () => {
    const msg = {
      text: "use `a &amp;lt; b`",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "use " },
                { type: "text", text: "a &lt; b", style: { code: true } },
              ],
            },
          ],
        },
      ],
    };
    expect(renderSlackMessageContent(msg)).toBe("use `a &lt; b`");
  });

  test("preserves literal entities and angle brackets across rich_text and plain_text blocks", () => {
    const msg = {
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "literal &lt; &gt; &amp; and raw <sha> " },
                { type: "link", url: "https://example.com", text: "a &lt; b > c" },
              ],
            },
            {
              type: "rich_text_preformatted",
              elements: [{ type: "text", text: "x &lt; y &amp; z &gt; 0" }],
            },
          ],
        },
        {
          type: "section",
          text: { type: "plain_text", text: "plain &lt;tag&gt; &amp; more" },
          fields: [
            { type: "plain_text", text: "field &lt;1&gt;" },
            { type: "mrkdwn", text: "mrkdwn &lt;decoded&gt;" },
          ],
        },
        {
          type: "context",
          elements: [
            { type: "plain_text", text: "ctx &amp; plain" },
            { type: "mrkdwn", text: "ctx &amp; mrkdwn" },
          ],
        },
      ],
    };
    expect(renderSlackMessageContent(msg)).toBe(
      [
        "literal &lt; &gt; &amp; and raw <sha> [a &lt; b > c](https://example.com)",
        "```x &lt; y &amp; z &gt; 0```",
        "plain &lt;tag&gt; &amp; more",
        "field &lt;1&gt;",
        "mrkdwn <decoded>",
        "ctx &amp; plain",
        "ctx & mrkdwn",
      ].join("\n\n"),
    );
  });
});
