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
 * caused, every call runs alone and the rejected ones get one more try. `downloads` is how many
 * files a one-at-a-time run would have downloaded between the calls made so far.
 */
export function burstSafeClient(client: SlackApiClient, downloads: () => number): SlackApiClient {
  const overlapped = new Set<Promise<unknown>>();
  let queue: Promise<unknown> = Promise.resolve();
  let serial = false;
  const started = Date.now();
  let busy = 0;
  let answered = 0;
  let caughtUp = false;

  const api = async (method: string, params: Record<string, unknown>) => {
    const send = async () => {
      const sent = Date.now();
      const response = await client.api(method, params).catch((error: unknown) => {
        if (!isDroppedCall(error)) {
          throw error;
        }
        return client.api(method, params);
      });
      busy += Date.now() - sent;
      answered++;
      return response;
    };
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
      if (!caughtUp) {
        caughtUp = true;
        // A quota refills with time: wait as long as one-at-a-time calls would have taken so far.
        // The extra 1.2s is one refill at Slack's ~50 a minute, for downloads still to come.
        const serialMs = busy * (1 + downloads() / Math.max(answered, 1)) + 1200;
        await new Promise((r) => setTimeout(r, serialMs - (Date.now() - started)));
      }
      return send();
    });
    queue = alone.catch(() => {});
    return alone;
  };

  return { api } as unknown as SlackApiClient;
}
