/** A pass is valid until its `validUntil` instant, exclusive. */
export function isValid(pass, now) {
  return now < Date.parse(pass.validUntil);
}
