import { type DownloadResult, tryDownloadSlackFile } from "./files.ts";
import { getSlackRateLimitMaxWaitMs } from "./client.ts";
import { getCommandTimeoutMs } from "../lib/command-timeout.ts";

export const DOWNLOAD_CONCURRENCY = 5;
// A file is held in memory while it downloads, so larger ones (or unknown sizes) run alone.
const MAX_BYTES_IN_FLIGHT = 8 * 1024 * 1024;
// Total wait per command for a rate limit that parallel requests may have caused.
const MAX_BURST_WAIT_MS = 10_000;
// Time left for the downloads themselves before the command watchdog fires.
const WATCHDOG_MARGIN_MS = 2_000;

type DownloadInput = Parameters<typeof tryDownloadSlackFile>[0];

/** A failure that a serial download might not have had. */
function mayBeBurst(result: DownloadResult): result is Extract<DownloadResult, { ok: false }> {
  if (result.ok) {
    return false;
  }
  const status = result.httpStatus ?? 0;
  return status === 429 || status >= 500 || /^(Network error|Failed to read)/.test(result.error);
}

/**
 * One per command: after the first refusal, every later download runs one at a time.
 * `total` is how many downloads the command expects, to judge whether a wait still fits.
 */
export function createDownloader(total: number) {
  let limit = DOWNLOAD_CONCURRENCY;
  let active = 0;
  let bytes = 0;
  let pausedUntil = 0;
  let burstWaitLeft = MAX_BURST_WAIT_MS;
  // Counts the moments at which requests overlapped.
  let overlaps = 0;
  let succeeded = 0;
  let succeededMs = 0;
  let waiting: (() => void)[] = [];

  async function attempt(input: DownloadInput, size: number) {
    while (active >= limit || (active > 0 && bytes + size > MAX_BYTES_IN_FLIGHT)) {
      await new Promise<void>((wake) => waiting.push(wake));
    }
    active++;
    bytes += size;
    const before = overlaps;
    if (active > 1) {
      overlaps++;
    }
    try {
      const pauseMs = pausedUntil - Date.now();
      if (pauseMs > 0) {
        await new Promise((wake) => setTimeout(wake, pauseMs));
      }
      const start = Date.now();
      const result = await tryDownloadSlackFile(input);
      const ms = Date.now() - start;
      if (result.ok) {
        succeeded++;
        succeededMs += ms;
      }
      return { result, ms, overlapped: overlaps > before };
    } finally {
      active--;
      bytes -= size;
      for (const wake of waiting.splice(0)) {
        wake();
      }
    }
  }

  /** Delays later downloads for the Retry-After time. Returns false if that wait is not allowed. */
  function pause(waitMs: number, requestMs: number): boolean {
    const now = Date.now();
    const until = Math.max(pausedUntil, now + waitMs);
    // A value set by the user wins: the same rule as for API calls.
    if (process.env.AGENT_SLACK_RATE_LIMIT_MAX_WAIT_MS?.trim()) {
      if (waitMs > getSlackRateLimitMaxWaitMs()) {
        return false;
      }
    } else {
      const added = until - Math.max(pausedUntil, now);
      const rest = (total - succeeded) * (succeeded ? succeededMs / succeeded : requestMs);
      const beforeWatchdog = getCommandTimeoutMs() - process.uptime() * 1000 - WATCHDOG_MARGIN_MS;
      if (!overlaps || added > burstWaitLeft || until - now + rest > beforeWatchdog) {
        return false;
      }
      burstWaitLeft -= added;
    }
    pausedUntil = until;
    return true;
  }

  return async function download(input: DownloadInput, size?: number): Promise<DownloadResult> {
    const cost = size ?? MAX_BYTES_IN_FLIGHT;
    const { result, ms, overlapped } = await attempt(input, cost);
    if (!mayBeBurst(result)) {
      return result;
    }
    limit = 1;
    const waitMs = (result.retryAfterSec ?? 0) * 1000;
    const waited = waitMs > 0 && pause(waitMs, ms);
    // A rate limit that hit a lone request would hit a serial run too, so only a wait can help.
    if (result.httpStatus === 429 && !overlapped && !waited) {
      return result;
    }
    return (await attempt(input, cost)).result;
  };
}
