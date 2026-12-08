const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** The duration text a spec accepts: a whole number and one unit. A bare number is not a duration. */
export const DURATION_PATTERN = /^[1-9][0-9]*[smhd]$/;

/** `"90m"` to `5_400_000`. Returns `undefined` for anything that is not a duration. */
export function durationMs(text: unknown): number | undefined {
  if (typeof text !== "string" || !DURATION_PATTERN.test(text)) return undefined;
  const unit = text.slice(-1) as keyof typeof UNIT_MS;
  const ms = Number(text.slice(0, -1)) * UNIT_MS[unit];
  return Number.isSafeInteger(ms) ? ms : undefined;
}
