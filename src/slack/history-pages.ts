import type { SlackApiClient } from "./client.ts";

// Slack allows 999 but recommends at most 200, so only later pages grow and any failure goes back.
const MAX_PAGE_SIZE = 999;
// Short, so that a stalled large page leaves time for the retry before the 30s command watchdog.
const LARGE_PAGE_TIMEOUT_MS = 5_000;

export function createHistoryPager(client: SlackApiClient) {
  let large = client.isBrowserAuth;
  return async (
    params: Record<string, unknown> & { limit: number },
    pageIndex: number,
  ): Promise<Record<string, unknown>> => {
    if (large && pageIndex > 0) {
      try {
        // Doubling keeps an early exit from downloading much more than it reads.
        const limit = Math.min(params.limit * 2 ** pageIndex, MAX_PAGE_SIZE);
        return await client.api(
          "conversations.history",
          { ...params, limit },
          { maxTimeoutMs: LARGE_PAGE_TIMEOUT_MS },
        );
      } catch (error) {
        if (
          /ratelimited|rate.limit|HTTP 429|invalid_auth|not_authed|token_|account_inactive/i.test(
            String(error),
          )
        ) {
          throw error;
        }
        large = false;
      }
    }
    return client.api("conversations.history", params);
  };
}
