/** Convert a zero-based stop index to A...Z, AA...ZZ style labels. */
export function stopLabel(index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) return "?";

  let value = index + 1;
  let label = "";
  while (value > 0) {
    value -= 1;
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26);
  }
  return label;
}

/**
 * A stop's short name for display beside its name, or undefined when it adds
 * nothing: empty, the same as the name, or a cut of it (the route editor keeps
 * the first 32 characters before a comma), ignoring case and whitespace.
 */
export function distinctShortName(stop: { name: string; shortName?: string | null }): string | undefined {
  const shortName = stop.shortName?.trim();
  if (!shortName) return undefined;
  const squash = (value: string) => value.replace(/\s+/g, "").toLocaleLowerCase();
  return squash(stop.name).startsWith(squash(shortName)) ? undefined : shortName;
}
