const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export function getCommandTimeoutMs(): number {
  const raw = process.env.AGENT_SLACK_COMMAND_TIMEOUT_MS?.trim();
  if (!raw) {
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }
  return Math.floor(parsed);
}
