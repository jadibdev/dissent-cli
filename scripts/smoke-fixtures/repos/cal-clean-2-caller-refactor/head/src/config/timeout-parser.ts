const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 300_000;

function assertWithinRange(ms: number): number {
  if (ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
    throw new RangeError(
      `Timeout ${ms}ms is out of bounds (${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}ms).`,
    );
  }
  return ms;
}

export function parseBoundedTimeoutMs(
  rawInput: string | number | undefined,
  defaultMs = 30_000,
): number {
  if (rawInput === undefined) {
    return defaultMs;
  }
  const normalized = typeof rawInput === "string" ? rawInput.trim() : rawInput;
  if (normalized === "") {
    return defaultMs;
  }
  const numeric = typeof normalized === "number" ? normalized : Number(normalized);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
    throw new TypeError(
      `Invalid timeout value '${String(rawInput)}': expected an integer in milliseconds.`,
    );
  }
  return assertWithinRange(numeric);
}

export function resolveRequestDeadline(nowMs: number, rawTimeout?: string | number): number {
  return nowMs + parseBoundedTimeoutMs(rawTimeout);
}
