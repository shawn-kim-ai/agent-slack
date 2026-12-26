import { type DownloadResult, tryDownloadSlackFile } from "./files.ts";

export const DOWNLOAD_CONCURRENCY = 10;

// Bun re-sends a request that dies on a reused socket, but not on a fresh one.
// Parallel downloads open more fresh sockets, so retry a network error once here.
export async function downloadWithRetry(
  input: Parameters<typeof tryDownloadSlackFile>[0],
): Promise<DownloadResult> {
  const result = await tryDownloadSlackFile(input);
  return !result.ok && result.error.startsWith("Network error:")
    ? tryDownloadSlackFile(input)
    : result;
}
