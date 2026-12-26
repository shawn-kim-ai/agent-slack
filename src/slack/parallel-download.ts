import { type DownloadResult, tryDownloadSlackFile } from "./files.ts";
import { getSlackRateLimitMaxWaitMs } from "./client.ts";

export const DOWNLOAD_CONCURRENCY = 5;
// A file is held in memory while it downloads, so larger ones (or unknown sizes) run alone.
const MAX_BYTES_IN_FLIGHT = 8 * 1024 * 1024;

type DownloadInput = Parameters<typeof tryDownloadSlackFile>[0];

/** A failure that a serial download might not have had. */
function mayBeBurst(result: DownloadResult): result is Extract<DownloadResult, { ok: false }> {
  if (result.ok) {
    return false;
  }
  const status = result.httpStatus ?? 0;
  return status === 429 || status >= 500 || /^(Network error|Failed to read)/.test(result.error);
}

/** One per command: after the first refusal, every later download runs one at a time. */
export function createDownloader() {
  let limit = DOWNLOAD_CONCURRENCY;
  let active = 0;
  let bytes = 0;
  let pausedUntil = 0;
  let waiting: (() => void)[] = [];

  async function attempt(input: DownloadInput, size: number): Promise<DownloadResult> {
    while (active >= limit || (active > 0 && bytes + size > MAX_BYTES_IN_FLIGHT)) {
      await new Promise<void>((wake) => waiting.push(wake));
    }
    active++;
    bytes += size;
    try {
      const pause = pausedUntil - Date.now();
      if (pause > 0) {
        await new Promise((wake) => setTimeout(wake, pause));
      }
      return await tryDownloadSlackFile(input);
    } finally {
      active--;
      bytes -= size;
      for (const wake of waiting.splice(0)) {
        wake();
      }
    }
  }

  return async function download(input: DownloadInput, size?: number): Promise<DownloadResult> {
    const cost = size ?? MAX_BYTES_IN_FLIGHT;
    const result = await attempt(input, cost);
    if (!mayBeBurst(result)) {
      return result;
    }
    limit = 1;
    const waitMs = (result.retryAfterSec ?? 0) * 1000;
    // Same policy as API calls: never sleep longer than the user allows.
    if (waitMs <= getSlackRateLimitMaxWaitMs()) {
      pausedUntil = Math.max(pausedUntil, Date.now() + waitMs);
    }
    return attempt(input, cost);
  };
}
