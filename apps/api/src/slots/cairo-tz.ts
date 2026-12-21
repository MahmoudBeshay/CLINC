/**
 * Clinic timezone: Africa/Cairo = fixed UTC+3 (Egypt has no DST).
 * A fixed offset is correct here and keeps slot math deterministic and testable.
 * All slot/window/cancel math operates on Cairo calendar dates; storage is
 * timestamptz (UTC) per docs/05-data-model.md.
 */
const CAIRO_OFFSET_MS = 3 * 60 * 60 * 1000;

/** Midnight in Cairo on the given (local-to-cairo) calendar date, as a UTC Date. */
export function cairoDate(year: number, month1To12: number, day: number): Date {
  return new Date(Date.UTC(year, month1To12 - 1, day, 0, 0, 0) - CAIRO_OFFSET_MS);
}

/** The Cairo calendar date ('YYYY-MM-DD') a UTC instant falls on. */
export function toCairoDayKey(instant: Date): string {
  const shifted = new Date(instant.getTime() + CAIRO_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Step Cairo calendar days from a midnight-cairo Date (UTC instant). */
export function addDays(midnightCairo: Date, days: number): Date {
  return new Date(midnightCairo.getTime() + days * 24 * 60 * 60 * 1000);
}
