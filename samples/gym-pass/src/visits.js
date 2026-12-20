const DAY_MS = 86_400_000;

/** Visits less than `days` days before `now`. */
export function recentVisits(visits, now, days = 90) {
  return visits.filter((v) => now - Date.parse(v.at) < days * DAY_MS);
}
