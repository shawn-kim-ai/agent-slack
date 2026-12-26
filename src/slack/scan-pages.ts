import type { SlackApiClient } from "./client.ts";
import { getString, isRecord } from "../lib/object-type-guards.ts";

const PAGE_TOO_LARGE = /limit_required|invalid_limit|internal_error|fatal_error|HTTP 500|= 500/;

// For scans that only look things up: ask for Slack's largest page to save rate-limited calls.
export async function* scanPages(
  client: SlackApiClient,
  method: string,
  params: Record<string, unknown> = {},
): AsyncGenerator<Record<string, unknown>> {
  let limit = 999;
  let cursor: string | undefined;
  for (;;) {
    let resp: Record<string, unknown>;
    try {
      resp = await client.api(method, { ...params, limit, cursor });
    } catch (err) {
      if (limit === 200 || !PAGE_TOO_LARGE.test(String(err))) {
        throw err;
      }
      limit = 200;
      continue;
    }
    yield resp;
    const meta = isRecord(resp.response_metadata) ? resp.response_metadata : null;
    cursor = meta ? getString(meta.next_cursor) : undefined;
    if (!cursor) {
      return;
    }
  }
}
