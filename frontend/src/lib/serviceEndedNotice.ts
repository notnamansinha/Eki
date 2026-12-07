/** How long passengers see "Service ended" on a route after its ride ends (#664). */
export const SERVICE_ENDED_NOTICE_MS = 5 * 60_000;

export interface ServiceEndedNotice {
  routeId: string;
  endedAt: number;
}

export function isServiceEndedNoticeActive(
  notice: ServiceEndedNotice | null | undefined,
  routeId: string,
  now: number,
): boolean {
  return Boolean(notice && notice.routeId === routeId && now >= notice.endedAt && now - notice.endedAt < SERVICE_ENDED_NOTICE_MS);
}

/**
 * The next departure is shown only when the configured daily service start time
 * is known; otherwise the note is just "Service ended".
 */
export function serviceEndedMessage(serviceStartTime?: string | null): string {
  const time = serviceStartTime?.trim();
  return time ? `Service ended · next departure ${time}` : "Service ended";
}
