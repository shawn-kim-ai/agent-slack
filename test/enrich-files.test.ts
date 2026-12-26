import { expect, test } from "bun:test";
import type { SlackApiClient } from "../src/slack/client.ts";
import { enrichFiles } from "../src/slack/message-api-parsing.ts";

test("asks files.info only for a file that lacks something output or download needs", async () => {
  const asked: unknown[] = [];
  const client = {
    api: async (_method: string, params: Record<string, unknown>) => {
      asked.push(params.file);
      return { file: { name: "late.txt", mimetype: "text/plain", filetype: "text" } };
    },
  } as unknown as SlackApiClient;
  const snippet = {
    name: "a.txt",
    mimetype: "text/plain",
    filetype: "text",
    mode: "snippet",
    url_private_download: "https://files.slack.com/a",
  };

  const files = await enrichFiles(client, [
    { ...snippet, id: "F1" },
    { ...snippet, id: "F2", url_private_download: undefined },
    { ...snippet, id: "F3", filetype: undefined },
    { ...snippet, id: "F4", name: undefined },
  ]);

  expect(asked).toEqual(["F2", "F3", "F4"]);
  expect(files.map((f) => f.name)).toEqual(["a.txt", "a.txt", "a.txt", "late.txt"]);
});
