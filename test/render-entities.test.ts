import { describe, expect, test } from "bun:test";
import { renderSlackMessageContent } from "../src/slack/render.ts";

describe("renderSlackMessageContent", () => {
  test("matches Slack display for headers, plain sections and mrkdwn", () => {
    const blocks = [
      {
        type: "header",
        text: { type: "plain_text", text: "헤더 · &lt;sha&gt; &amp; &lt;sha&gt;" },
      },
      {
        type: "section",
        text: { type: "plain_text", text: "일반 · &lt;sha&gt; &amp; &lt;sha&gt;" },
      },
      { type: "section", text: { type: "mrkdwn", text: "mrkdwn · &lt;sha&gt; &amp;" } },
    ];
    expect(renderSlackMessageContent({ blocks })).toBe(
      "헤더 · <sha> & <sha>\n\n일반 · <sha> & <sha>\n\nmrkdwn · <sha> &",
    );
  });

  test("decodes one layer without turning plain text into links or mentions", () => {
    const text = "&amp;lt;sha&amp;gt; &amp;amp; <@U123> <https://example.com|label> &lt;!here&gt;";
    const blocks = [{ type: "section", text: { type: "plain_text", text } }];
    expect(renderSlackMessageContent({ blocks })).toBe(
      "&lt;sha&gt; &amp; <@U123> <https://example.com|label> <!here>",
    );
  });

  test("decodes header entities without interpreting mentions and deduplicates equivalent fallback text", () => {
    const text = "R&D <sha> <@U123>";
    const header = {
      type: "header",
      text: { type: "plain_text", text: "R&amp;D &lt;sha&gt; <@U123>" },
    };
    expect(renderSlackMessageContent({ blocks: [header] })).toBe(text);
    expect(
      renderSlackMessageContent({
        blocks: [header],
        text: "R&amp;D &lt;sha&gt; &lt;@U123&gt;",
      }),
    ).toBe(text);
    const section = { type: "section", text: { type: "mrkdwn", text: "&lt;sha&gt; <@U123>" } };
    expect(renderSlackMessageContent({ blocks: [header, section] })).toBe(`${text}\n\n<sha> @U123`);
  });

  test("decodes button labels while preserving URLs and image descriptions", () => {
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
      [`*${url}*`, `A & B: ${url}`, `A & B: ${url}`, `&lt;alt&gt;: ${url}`].join("\n\n"),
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

  test("preserves rich_text literals and decodes plain_text once", () => {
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
        "plain <tag> & more",
        "field <1>",
        "mrkdwn <decoded>",
        "ctx & plain",
        "ctx & mrkdwn",
      ].join("\n\n"),
    );
  });
});
