import type { SlackApiClient } from "./client.ts";
import { isRecord } from "../lib/object-type-guards.ts";

export function isSlackRateLimitError(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  if (error.code === "slack_webapi_rate_limited_error") {
    return true;
  }
  return (
    error instanceof Error &&
    (error.message.includes("was rate limited") || error.message.includes("Slack HTTP 429"))
  );
}

// No answer from Slack at all. Timeouts are left out: a retry would double a long wait.
function isDroppedCall(error: unknown): boolean {
  if (isSlackRateLimitError(error) || (error instanceof Error && /timed out/.test(error.message))) {
    return false;
  }
  return !(isRecord(error) && isRecord(error.data) && "ok" in error.data);
}

/**
 * For overlapped calls: a dropped call is retried once. After a 429, which overlapping may have
 * caused, every call runs alone and the rejected ones get one more try.
 */
export function burstSafeClient(client: SlackApiClient) {
  const overlapped = new Set<Promise<unknown>>();
  let queue: Promise<unknown> = Promise.resolve();
  let serial = false;
  let historyLimit: unknown;

  const api = async (method: string, params: Record<string, unknown>) => {
    const send = () =>
      client.api(method, params).catch((error: unknown) => {
        if (!isDroppedCall(error)) {
          throw error;
        }
        return client.api(method, params);
      });
    if (!serial) {
      const call = send();
      overlapped.add(call);
      try {
        return await call;
      } catch (error) {
        if (!isSlackRateLimitError(error)) {
          throw error;
        }
        serial = true;
      } finally {
        overlapped.delete(call);
      }
    }
    const alone = queue.then(async () => {
      await Promise.allSettled(overlapped);
      if (method === "conversations.history" && historyLimit) {
        throw historyLimit;
      }
      try {
        return await send();
      } catch (error) {
        // Rate limited with nothing else in flight: a real quota, not a burst.
        if (method === "conversations.history" && isSlackRateLimitError(error)) {
          historyLimit = error;
        }
        throw error;
      }
    });
    queue = alone.catch(() => {});
    return alone;
  };

  return {
    client: { api } as unknown as SlackApiClient,
    historyLimited: () => Boolean(historyLimit),
  };
}
