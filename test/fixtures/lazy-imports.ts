import https from "node:https";

// Preload for test/lazy-imports.test.ts: fake Slack, then report which heavy packages loaded.
globalThis.fetch = (async (input: string | URL | Request) =>
  Response.json(
    String(input).includes("conversations.history")
      ? { ok: true, messages: [{ ts: "1700000000.000001", text: process.env.FIXTURE_TEXT }] }
      : { ok: true },
  )) as unknown as typeof fetch;

// @slack/web-api does not use fetch; fail its transport so nothing leaves the machine.
https.request = (() => {
  throw new Error("network blocked by fixture");
}) as unknown as typeof https.request;

process.on("exit", () => {
  const loaded = ["@slack/web-api", "turndown", "node-emoji"].filter((name) =>
    Object.keys(require.cache).some((path) =>
      path.replaceAll("\\", "/").includes(`/node_modules/${name}/`),
    ),
  );
  process.stderr.write(`LOADED=${JSON.stringify(loaded)}\n`);
});
