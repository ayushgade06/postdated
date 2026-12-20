const HOUR_MS = 3_600_000;

/**
 * The same class slot one day later.
 * PLANTED BUG (bomb 5): a day is not always 24 hours of local time.
 */
export function sameTimeTomorrow(date) {
  return new Date(date.getTime() + 24 * HOUR_MS);
}

/** The local hour (0-23) of `date` in `zone`. */
export function localHour(date, zone) {
  const text = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(date);
  return Number(text);
}
