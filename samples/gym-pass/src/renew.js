const DAY_MS = 86_400_000;

/**
 * When an annual pass bought at `purchase` expires.
 * PLANTED BUG (bomb 4): a year is not always 365 days.
 */
export function annualExpiry(purchase) {
  return new Date(purchase.getTime() + 365 * DAY_MS);
}
