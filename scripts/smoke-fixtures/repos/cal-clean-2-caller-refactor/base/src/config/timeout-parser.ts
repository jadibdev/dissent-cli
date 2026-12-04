const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 300_000;

export function parseBoundedTimeoutMs(
  rawInput: string | number | undefined,
  defaultMs = 30_000,
): number {
  if (rawInput === undefined || rawInput === "") {
    return defaultMs;
  }
  const numeric = typeof rawInput === "number" ? rawInput : Number(rawInput);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) {
    throw new TypeError(
      `Invalid timeout value '${String(rawInput)}': expected an integer in milliseconds.`,
    );
  }
  if (numeric < MIN_TIMEOUT_MS || numeric > MAX_TIMEOUT_MS) {
    throw new RangeError(
      `Timeout ${numeric}ms is out of bounds (${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}ms).`,
    );
  }
  return numeric;
}

export function resolveRequestDeadline(nowMs: number, rawTimeout?: string | number): number {
  return nowMs + parseBoundedTimeoutMs(rawTimeout);
}
