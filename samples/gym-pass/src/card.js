const DAY_MS = 86_400_000;

/** ISO 8601 week number (1-53) of a UTC date. */
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  return Math.ceil(((d.getTime() - yearStart) / DAY_MS + 1) / 7);
}

/**
 * Week code printed on a member card, like `2027-W05`.
 * PLANTED BUG (bomb 3): uses the calendar year instead of the ISO week-year,
 * so the first days of January that still belong to the last ISO week of the
 * previous year get codes like `2027-W53`.
 */
export function weekCode(date) {
  return `${date.getUTCFullYear()}-W${String(isoWeek(date)).padStart(2, "0")}`;
}
