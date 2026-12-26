import { type DownloadResult, tryDownloadSlackFile } from "./files.ts";

export const DOWNLOAD_CONCURRENCY = 5;
// A file is held in memory while it downloads, so larger ones (or unknown sizes) run alone.
const MAX_BYTES_IN_FLIGHT = 8 * 1024 * 1024;
// A slow shared link inflates the serial estimate, and the command watchdog fires at 30s.
const MAX_CATCH_UP_MS = 15_000;

type DownloadInput = Parameters<typeof tryDownloadSlackFile>[0];

/** A failure that a serial download might not have had. */
function mayBeBurst(result: DownloadResult): boolean {
  if (result.ok) {
    return false;
  }
  const status = result.httpStatus ?? 0;
  return status === 429 || status >= 500 || /^(Network error|Failed to read)/.test(result.error);
}

/**
 * One per command. On the first refusal after downloads overlapped, it waits until a serial
 * run would have got this far (within MAX_CATCH_UP_MS), retries the refused files and
 * continues one at a time.
 */
export function createDownloader() {
  let limit = DOWNLOAD_CONCURRENCY;
  let active = 0;
  let bytes = 0;
  let overlapped = false;
  let startedAt: number | undefined;
  // About how long the finished downloads would have taken one at a time.
  let serialMs = 0;
  let catchUp: Promise<unknown> | undefined;
  let waiting: (() => void)[] = [];

  return async function download(input: DownloadInput, size?: number): Promise<DownloadResult> {
    const cost = size ?? MAX_BYTES_IN_FLIGHT;
    while (active >= limit || (active > 0 && bytes + cost > MAX_BYTES_IN_FLIGHT)) {
      await new Promise<void>((wake) => waiting.push(wake));
    }
    active++;
    bytes += cost;
    overlapped ||= active > 1;
    startedAt ??= Date.now();
    let inStep = false;
    let result: DownloadResult;
    try {
      if (limit === 1) {
        // The first to get here runs alone, so every earlier download is in `serialMs`.
        catchUp ??= new Promise((wake) => {
          const behind = Math.min(serialMs, MAX_CATCH_UP_MS) - (Date.now() - startedAt!);
          setTimeout(wake, Math.max(0, behind));
        });
        await catchUp;
        inStep = true;
      }
      const start = Date.now();
      result = await tryDownloadSlackFile(input);
      if (!mayBeBurst(result)) {
        serialMs += Date.now() - start;
      }
    } finally {
      active--;
      bytes -= cost;
      for (const wake of waiting.splice(0)) {
        wake();
      }
    }
    // Once in step with a serial run, a failure is final, as it is there.
    if (inStep || !overlapped || !mayBeBurst(result)) {
      return result;
    }
    limit = 1;
    return download(input, size);
  };
}
