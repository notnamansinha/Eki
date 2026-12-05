export interface RTDBResumeLifecycle {
  connected: boolean;
  awaitingSnapshot: boolean;
  /** True once a real disconnect happened; the initial wait is not an outage. */
  outage: boolean;
  reconnectPending: boolean;
  resumeGeneration: number;
  connectionGeneration: number;
}

export const initialRTDBResumeLifecycle: RTDBResumeLifecycle = {
  connected: false,
  awaitingSnapshot: true,
  outage: false,
  reconnectPending: false,
  resumeGeneration: 0,
  connectionGeneration: 0,
};

export type RTDBResumeAction =
  | { type: "connection"; connected: boolean; outage?: boolean }
  | { type: "reconnect-requested" }
  | { type: "reconnect-cooldown-ended" }
  | { type: "first-load-timed-out" }
  | { type: "snapshot-received" };

export function reduceRTDBResumeLifecycle(
  state: RTDBResumeLifecycle,
  action: RTDBResumeAction,
): RTDBResumeLifecycle {
  switch (action.type) {
    case "connection":
      return {
        ...state,
        connected: action.connected,
        outage: state.outage || (!action.connected && action.outage === true),
        awaitingSnapshot: action.connected
          ? state.awaitingSnapshot
          : true,
        connectionGeneration:
          action.connected && !state.connected
            ? state.connectionGeneration + 1
            : state.connectionGeneration,
      };
    case "reconnect-requested":
      if (state.reconnectPending) return state;
      return {
        ...state,
        connected: false,
        awaitingSnapshot: true,
        outage: true,
        reconnectPending: true,
        resumeGeneration: state.resumeGeneration + 1,
      };
    case "reconnect-cooldown-ended":
      return { ...state, reconnectPending: false };
    case "first-load-timed-out":
      // A first snapshot that never comes (blocked socket, server down) is an
      // outage, not a slow load.
      return state.awaitingSnapshot && !state.outage ? { ...state, outage: true } : state;
    case "snapshot-received":
      return state.connected ? { ...state, awaitingSnapshot: false, outage: false } : state;
  }
}
