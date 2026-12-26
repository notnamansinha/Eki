/** The ride one From → To bar belongs to, and the React key that keeps or replaces it. */
export interface BoardingBarRide {
  bus: string;
  sessionId: string | undefined;
  key: string;
}

/**
 * The bar is replaced for every ride, so "on board", a join in flight and its
 * feedback never carry over to another one. The one exception is a bus that
 * had no ride yet and now starts its first: nothing could be joined before it,
 * and replacing the bar would close a stop list the passenger is reading.
 */
export function nextBoardingBarRide(
  previous: BoardingBarRide | null,
  bus: { routeId: string; busId: string; sessionId?: string },
): BoardingBarRide {
  const identity = `${bus.routeId}|${bus.busId}`;
  const sessionId = bus.sessionId || undefined;
  if (previous && previous.bus === identity && previous.sessionId === sessionId) return previous;
  const startsFirstRide = previous !== null && previous.bus === identity && previous.sessionId === undefined;
  return { bus: identity, sessionId, key: startsFirstRide ? previous.key : `${identity}|${sessionId ?? "waiting"}` };
}
