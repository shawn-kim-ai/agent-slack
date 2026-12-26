import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveChannelId } from "../src/slack/channels.ts";
import { resolveUserId, resolveUserIds } from "../src/slack/users.ts";

type Named = { id: string; name: string; deleted?: boolean; is_archived?: boolean };

const roots: string[] = [];
const previousXdg = process.env.XDG_RUNTIME_DIR;
let appDir = "";

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "name-cache-"));
  roots.push(root);
  process.env.XDG_RUNTIME_DIR = root;
  appDir = join(root, "agent-slack");
});

afterAll(async () => {
  if (previousXdg === undefined) {
    delete process.env.XDG_RUNTIME_DIR;
  } else {
    process.env.XDG_RUNTIME_DIR = previousXdg;
  }
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

// One item per list page, so the target's position is the cost of a scan.
function fakeSlack(items: Named[], options: { workspaceUrl?: string; infoError?: string } = {}) {
  const calls: string[] = [];
  const api = async (method: string, params: Record<string, string> = {}) => {
    calls.push(method);
    if (method === "search.messages") {
      return { messages: { matches: [] } };
    }
    if (method === "users.info" || method === "conversations.info") {
      if (options.infoError) {
        throw Object.assign(new Error(options.infoError), {
          data: { ok: false, error: options.infoError },
        });
      }
      const found = items.find((i) => i.id === (params.user ?? params.channel));
      return { user: found, channel: found };
    }
    const start = Number(params.cursor ?? 0);
    const page = items.slice(start, start + 1);
    const response_metadata = { next_cursor: start + 1 < items.length ? String(start + 1) : "" };
    return { members: page, channels: page, response_metadata };
  };
  const workspaceUrl = "workspaceUrl" in options ? options.workspaceUrl : "https://a.slack.com";
  return { client: { api, workspaceUrl } as never, calls };
}

const directory = (prefix: string): Named[] =>
  ["x", "y", "bob"].map((name, i) => ({ id: `${prefix}0000000${i}`, name }));

type Resolve = (client: never) => Promise<string | null>;
type Kind = {
  kind: string;
  list: string;
  info: string;
  gone: "deleted" | "is_archived";
  resolve: Resolve;
  missing: string | null;
  make: () => Named[];
};

const kinds: Kind[] = [
  {
    kind: "users",
    list: "users.list",
    info: "users.info",
    gone: "deleted",
    resolve: (client: never) => resolveUserId(client, "@Bob"),
    missing: null,
    make: () => directory("U"),
  },
  {
    kind: "channels",
    list: "conversations.list",
    info: "conversations.info",
    gone: "is_archived",
    resolve: (client: never) => resolveChannelId(client, "#bob"),
    missing: "Could not resolve channel name: #bob",
    make: () => directory("C"),
  },
];

describe.each(kinds)("remembered $kind", ({ list, info, gone, resolve, missing, make }) => {
  const attempt = (client: never) => resolve(client).catch((err: Error) => err.message);
  const scans = (calls: string[]) => calls.filter((c) => c === list).length;

  test("a repeat costs one check instead of a scan", async () => {
    const items = make();
    const first = fakeSlack(items);
    const id = await resolve(first.client);
    expect(scans(first.calls)).toBe(3);

    const second = fakeSlack(items);
    expect(await resolve(second.client)).toBe(id!);
    expect(second.calls.filter((c) => c !== "search.messages")).toEqual([info]);
  });

  test.each(["renamed", "gone"])("a %s entry is scanned again", async (change) => {
    const items = make();
    await resolve(fakeSlack(items).client);
    const old = items[2]!;
    items[2] = change === "renamed" ? { ...old, name: "robert" } : { ...old, [gone]: true };
    items.push({ id: `${old.id[0]}99999999`, name: "bob" });
    // An archived channel is absent from the list; a deactivated user is still listed.
    const listed =
      gone === "is_archived" && change === "gone" ? items.filter((_, i) => i !== 2) : items;
    if (change === "gone" && gone === "deleted") {
      items.splice(2, 1, items.pop()!, items[2]!);
    }

    const next = fakeSlack(listed);
    expect(await attempt(next.client)).toBe(`${old.id[0]}99999999`);
    expect(scans(next.calls)).toBeGreaterThan(0);
  });

  test("a name that no longer exists fails as before and is forgotten", async () => {
    const items = make();
    await resolve(fakeSlack(items).client);
    items[2]!.name = "robert";

    expect(await attempt(fakeSlack(items).client)).toBe(missing as never);
    const next = fakeSlack(items);
    await attempt(next.client);
    expect(next.calls).not.toContain(info);
  });

  test.each(["ratelimited", "internal_error"])("%s on the check surfaces", async (infoError) => {
    const items = make();
    await resolve(fakeSlack(items).client);

    const next = fakeSlack(items, { infoError });
    expect(await attempt(next.client)).toBe(infoError);
    expect(scans(next.calls)).toBe(0);
  });

  test.each(["missing_scope", "user_not_found", "channel_not_found"])(
    "%s on the check falls back to the scan",
    async (infoError) => {
      const items = make();
      const id = await resolve(fakeSlack(items).client);

      const next = fakeSlack(items, { infoError });
      expect(await resolve(next.client)).toBe(id!);
      expect(scans(next.calls)).toBe(3);
    },
  );

  test("an unknown workspace is never cached", async () => {
    const items = make();
    await resolve(fakeSlack(items, { workspaceUrl: undefined }).client);
    expect(await readdir(appDir).catch(() => [])).toEqual([]);
  });

  test("a corrupt or unwritable cache falls back to the scan", async () => {
    const items = make();
    const id = await resolve(fakeSlack(items).client);
    const [file] = await readdir(appDir);
    await writeFile(join(appDir, file!), '{"version":1,"users":{"bob":');
    expect(await resolve(fakeSlack(items).client)).toBe(id!);

    // A file where the directory should be makes every read and write fail.
    await rm(appDir, { recursive: true });
    await writeFile(appDir, "");
    expect(await resolve(fakeSlack(items).client)).toBe(id!);
  });
});

describe("remembered users with several inputs", () => {
  test("no more checks than the scan would cost", async () => {
    const items = directory("U").slice(0, 2);
    items.unshift(items.pop()!);
    const both = ["@x", "@y"];
    const ids = await resolveUserIds(fakeSlack(items).client, both);

    const cheaper = fakeSlack(items);
    expect(await resolveUserIds(cheaper.client, both)).toEqual(ids);
    expect(cheaper.calls).toEqual(["users.info", "users.info"]);
  });

  test("one unknown name means one scan and no checks", async () => {
    const items = directory("U");
    await resolveUserIds(fakeSlack(items).client, ["@bob"]);

    const next = fakeSlack(items);
    await resolveUserIds(next.client, ["@bob", "@x"]);
    expect(next.calls).not.toContain("users.info");
  });

  test("emails are not remembered and the file holds only names and ids", async () => {
    const items = directory("U");
    await resolveUserIds(fakeSlack(items).client, ["x@example.com"]);
    expect(await readdir(appDir).catch(() => [])).toEqual([]);

    await resolveUserIds(fakeSlack(items).client, ["@bob"]);
    const [file] = await readdir(appDir);
    expect(JSON.parse(await readFile(join(appDir, file!), "utf8")).users).toEqual({
      bob: { id: "U00000002", pages: 3 },
    });
  });
});
