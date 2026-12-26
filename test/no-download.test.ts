import { afterEach, describe, expect, mock, test } from "bun:test";
import { handleMessageGet, handleMessageList } from "../src/cli/message-read-actions.ts";
import { downloadMessageFiles } from "../src/cli/message-file-downloads.ts";
import { searchSlack } from "../src/slack/search.ts";

const originalFetch = globalThis.fetch;
const FILES = [
  {
    id: "F1",
    name: "clip.mp4",
    mimetype: "video/mp4",
    filetype: "mp4",
    mode: "hosted",
    url_private_download: "https://files.slack.com/files/F1",
  },
  {
    id: "F2",
    name: "a.txt",
    mimetype: "text/plain",
    filetype: "text",
    mode: "snippet",
    url_private_download: "https://files.slack.com/files/F2",
  },
];
const LISTED = FILES.map(({ name, mimetype, mode }) => ({ name, mimetype, mode }));

function setup() {
  const fetched = mock(() => Promise.reject(new Error("no download expected")));
  globalThis.fetch = fetched as unknown as typeof fetch;
  const methods: string[] = [];
  const message = { ts: "1700000000.000001", user: "U11111111", text: "hello", files: FILES };
  const client = {
    api: async (method: string) => {
      methods.push(method);
      return method === "search.messages"
        ? { messages: { matches: [{ ts: message.ts, channel: { id: "C12345678" } }] } }
        : { messages: [message] };
    },
  };
  const auth = { auth_type: "standard", token: "xoxb-test" };
  const ctx = {
    effectiveWorkspaceUrl: () => undefined,
    assertWorkspaceSpecifiedForChannelNames: async () => {},
    getClientForWorkspace: async () => ({ client, auth }),
    withAutoRefresh: async (input: { work: () => Promise<unknown> }) => input.work(),
  };
  return { fetched, methods, client, auth, ctx: ctx as never };
}

describe("--no-download", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const options = { maxBodyChars: "8000", download: false };

  test("message get and list list files without downloading or calling files.info", async () => {
    const { ctx, fetched, methods } = setup();
    const get = await handleMessageGet({
      ctx,
      targetInput: "C12345678",
      options: { ...options, ts: "1700000000.000001" },
    });
    const list = await handleMessageList({ ctx, targetInput: "C12345678", options });

    expect((get.message as { files: unknown }).files).toEqual(LISTED);
    expect((list.messages as { files: unknown }[])[0]!.files).toEqual(LISTED);
    expect(methods).not.toContain("files.info");
    expect(fetched).not.toHaveBeenCalled();
  });

  test("a file is listed wherever it appears once any message had its URL", async () => {
    const base = { channel_id: "C12345678", ts: "1.000001", text: "", markdown: "" };
    const entries = await downloadMessageFiles({
      auth: { auth_type: "standard", token: "xoxb-test" },
      messages: [
        { ...base, files: [{ id: "F1" }, { id: "F2" }] },
        { ...base, files: [FILES[0]!] },
      ],
      download: false,
    });

    expect(Object.keys(entries)).toEqual(["F1"]);
  });

  test("search messages lists files, and file search is refused", async () => {
    const { client, auth, fetched, methods } = setup();
    const run = (kind: "messages" | "files", channels?: string[]) =>
      searchSlack({
        client: client as never,
        auth: auth as never,
        options: { query: "hello", kind, channels, content_type: "snippet", download: false },
      });

    for (const channels of [undefined, ["C12345678"]]) {
      expect((await run("messages", channels)).messages![0]!.files).toEqual(LISTED);
    }
    await expect(run("files")).rejects.toThrow("requires downloads");
    expect(methods).not.toContain("files.info");
    expect(fetched).not.toHaveBeenCalled();
  });
});
