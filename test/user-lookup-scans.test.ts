import { describe, expect, test } from "bun:test";
import { getDmChannelForUsers, listUsers, resolveUserIds } from "../src/slack/users.ts";

type Member = {
  id?: string;
  name?: string;
  is_bot?: boolean;
  deleted?: boolean;
  profile?: { email?: string };
};
type Params = { limit?: number; cursor?: string; email?: string; users?: string };

// Cursors are plain offsets. `cap` models a server that returns short pages.
function fakeSlack(members: Member[], options: { cap?: number; lookup?: boolean } = {}) {
  const calls: string[] = [];
  const api = async (method: string, params: Params = {}) => {
    calls.push(method);
    if (method === "conversations.open") {
      return { channel: { id: "G1" } };
    }
    if (method === "conversations.list") {
      return { channels: [] };
    }
    if (method === "users.lookupByEmail") {
      const user = members.find((m) => m.id && m.profile?.email === params.email);
      if (!options.lookup || !user) {
        throw new Error("users_not_found");
      }
      return { user };
    }
    const start = Number(params.cursor ?? 0);
    const end = Math.min(start + Math.min(params.limit!, options.cap ?? 200), members.length);
    return {
      members: members.slice(start, end),
      response_metadata: { next_cursor: end < members.length ? String(end) : "" },
    };
  };
  return { client: { api } as never, calls };
}

const directory = (total: number, isBot: (i: number) => boolean = () => false): Member[] =>
  Array.from({ length: total }, (_, i) => ({ id: `U${i}`, name: `user${i}`, is_bot: isBot(i) }));

// The resolver as it was before the shared scan, one input at a time.
type OldClient = {
  api: (
    method: string,
    params: Params,
  ) => Promise<{
    user?: Member;
    members: Member[];
    response_metadata: { next_cursor: string };
  }>;
};

async function oldResolve(client: OldClient, input: string): Promise<string | null> {
  const trimmed = input.trim();
  if (/^[UW][A-Z0-9]{8,}$/.test(trimmed)) {
    return trimmed;
  }
  const looksLikeEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed) && !trimmed.startsWith("@");
  if (looksLikeEmail) {
    try {
      const byEmail = await client.api("users.lookupByEmail", { email: trimmed });
      if (byEmail.user?.id) {
        return byEmail.user.id;
      }
    } catch {
      // scan below
    }
  }
  const handle = (trimmed.startsWith("@") ? trimmed.slice(1) : trimmed).toLowerCase();
  if (!handle) {
    return null;
  }
  let cursor: string | undefined;
  for (;;) {
    const resp = await client.api("users.list", { limit: 200, cursor });
    const found = resp.members.find(
      (m: Member) =>
        m.name?.toLowerCase() === handle ||
        (looksLikeEmail && m.profile?.email?.toLowerCase() === trimmed.toLowerCase()),
    );
    if (found?.id) {
      return found.id;
    }
    cursor = resp.response_metadata.next_cursor;
    if (!cursor) {
      return null;
    }
  }
}

function seeded(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
}

describe("user lookup scans", () => {
  test("resolves the same ids as one-at-a-time lookups over random directories", async () => {
    for (let seed = 1; seed <= 500; seed++) {
      const random = seeded(seed);
      const names = ["ann", "Ann", "bob", "BOB", "cat", "dee@x.io", "eve", ""];
      const emails = ["ann@x.io", "Bob@X.io", "dee@x.io", "zed@x.io"];
      const members: Member[] = Array.from({ length: random(30) }, (_, i) => ({
        id: random(8) === 0 ? undefined : `U0000000${100 + i}`,
        name: names[random(names.length)],
        is_bot: random(4) === 0,
        deleted: random(4) === 0,
        profile: random(2) === 0 ? { email: emails[random(emails.length)] } : {},
      }));
      const pool = [...names, ...emails, "@ann", "@Cat", "@", "nobody", "U01ABCDEFG", " eve "];
      const inputs = Array.from({ length: 1 + random(6) }, () => pool[random(pool.length)]!);
      const options = { cap: 1 + random(7), lookup: random(2) === 0 };

      const expected: (string | null)[] = [];
      for (const input of inputs) {
        expected.push(await oldResolve(fakeSlack(members, options).client, input));
      }
      const actual = await resolveUserIds(fakeSlack(members, options).client, inputs);
      expect({ seed, ids: actual }).toEqual({ seed, ids: expected });

      const wanted = inputs.filter((input) => input.trim());
      const missing = wanted.find((input) => !expected[inputs.indexOf(input)]);
      if (wanted.length === 0) {
        continue;
      }
      const open = getDmChannelForUsers(fakeSlack(members, options).client, wanted);
      if (missing !== undefined) {
        await expect(open).rejects.toThrow(`Could not resolve user: ${missing}`);
      } else {
        expect((await open).user_ids).toEqual(
          expected.filter((_, i) => inputs[i]!.trim()) as never,
        );
      }
    }
  });

  test("resolves every handle in one scan and stops when all are found", async () => {
    const { client, calls } = fakeSlack(directory(5000));
    expect(await resolveUserIds(client, ["@user300", "@USER2", "@user300"])).toEqual([
      "U300",
      "U2",
      "U300",
    ]);
    expect(calls).toEqual(["users.list", "users.list"]);
  });

  test("user list walks every person once, in order, across bot runs", async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const random = seeded(seed);
      const botShare = random(10);
      const members = directory(random(700), () => random(10) < botShare);
      const limit = 1 + random(250);
      const { client } = fakeSlack(members, { cap: random(2) === 0 ? 1 + random(200) : 200 });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listUsers(client, { limit, cursor });
        cursor = page.next_cursor;
        expect(page.users.length).toBeLessThanOrEqual(limit);
        if (cursor) {
          expect(page.users).toHaveLength(limit);
        }
        seen.push(...page.users.map((u) => u.id));
      } while (cursor);
      expect({ seed, seen }).toEqual({
        seed,
        seen: members.filter((m) => !m.is_bot).map((m) => m.id!),
      });
    }
  });

  test("user list crosses a long run of bots without shrinking the page", async () => {
    const { client, calls } = fakeSlack(directory(1000, (i) => i >= 199 && i < 699));
    expect((await listUsers(client, { limit: 200 })).users).toHaveLength(200);
    expect(calls.filter((m) => m === "users.list").length).toBeLessThanOrEqual(8);
  });

  test("user list sends today's page sizes across a short bot run", async () => {
    const members = directory(400, (i) => i % 100 < 10 && i >= 20);
    const sizes: number[] = [];
    const { client } = fakeSlack(members);
    const api = (client as { api: (m: string, p: Params) => Promise<unknown> }).api;
    const spy = {
      api: (method: string, params: Params) => {
        if (method === "users.list") {
          sizes.push(params.limit!);
        }
        return api(method, params);
      },
    };
    await listUsers(spy as never, { limit: 200 });
    expect(sizes).toEqual([200, 10, 10]);
  });

  test("user list ends when the server ignores limit", async () => {
    const members = directory(50);
    let reads = 0;
    const client = {
      api: async (method: string) => {
        if (method === "users.list" && ++reads > 5) {
          throw new Error("looping");
        }
        return method === "users.list" ? { members } : { channels: [] };
      },
    };
    expect((await listUsers(client as never, { limit: 5 })).users).toHaveLength(5);
    expect(reads).toBe(1);
  });
});
