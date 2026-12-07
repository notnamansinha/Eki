export const DEFAULT_NO_BUSES_MESSAGE = "No buses running";
/** Mirrors the backend minimum: shorter headlines such as "TEA" (#687) are junk. */
export const MIN_NO_BUSES_MESSAGE_LENGTH = 4;

/** Headline passengers see; a missing or junk stored value falls back to the default copy. */
export function resolveNoBusesMessage(stored: string | undefined | null): string {
  const trimmed = (stored ?? "").trim();
  return trimmed.length >= MIN_NO_BUSES_MESSAGE_LENGTH ? trimmed : DEFAULT_NO_BUSES_MESSAGE;
}

/**
 * Inserts the admin-configured service start time into the "no buses" sub-message.
 * A function replacer keeps `$&`, `$'`, `` $` `` and `$$` in the stored time literal,
 * so the admin preview and the passenger empty state show exactly what was saved.
 */
export function formatNoBusesSubMessage(template: string, serviceStartTime: string): string {
  return template.replace("{time}", () => serviceStartTime);
}
