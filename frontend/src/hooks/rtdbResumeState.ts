/**
 * The reconnect grace of one outage (NEW-6): "none" while live data flows,
 * "pending" while the socket is down on a hidden page, "running" for at most
 * FIRST_LOAD_GRACE_MS once the page is visible, then "spent" until the next
 * snapshot. A grace runs once per outage, so a flapping socket cannot extend it.
 */
export type ReconnectGrace = "none" | "pending" | "running" | "spent";

export interface RTDBResumeLifecycle {
  connected: boolean;
  awaitingSnapshot: boolean;
  /** True once a real disconnect happened; the initial wait is not an outage. */
  outage: boolean;
  reconnectPending: boolean;
  resumeGeneration: number;
  connectionGeneration: number;
  reconnectGrace: ReconnectGrace;
  /** Counts grace starts, so a timer from an earlier outage cannot end this one. */
  graceEpisode: number;
}

export const initialRTDBResumeLifecycle: RTDBResumeLifecycle = {
  connected: false,
  awaitingSnapshot: true,
  outage: false,
  reconnectPending: false,
  resumeGeneration: 0,
  connectionGeneration: 0,
  reconnectGrace: "none",
  graceEpisode: 0,
};

export type RTDBResumeAction =
  | {
    type: "connection";
    connected: boolean;
    outage?: boolean;
    /** Page visibility and `navigator.onLine` when the change was seen. */
    visible?: boolean;
    browserOnline?: boolean;
  }
  | { type: "reconnect-requested" }
  | { type: "reconnect-cooldown-ended" }
  | { type: "first-load-timed-out" }
  | { type: "snapshot-received" }
  | { type: "page-visible" }
  | { type: "reconnect-grace-ended"; episode: number };

function startGrace(state: RTDBResumeLifecycle): RTDBResumeLifecycle {
  return { ...state, reconnectGrace: "running", graceEpisode: state.graceEpisode + 1 };
}

/** A drop after the first connection opens its outage's grace; an offline browser spends it. */
function graceAfterDrop(state: RTDBResumeLifecycle, visible?: boolean, browserOnline?: boolean): RTDBResumeLifecycle {
  if (state.connectionGeneration === 0) return state;
  if (browserOnline === false) return { ...state, reconnectGrace: "spent" };
  if (state.reconnectGrace !== "none") return state;
  return visible === false ? { ...state, reconnectGrace: "pending" } : startGrace(state);
}

export function reduceRTDBResumeLifecycle(
  state: RTDBResumeLifecycle,
  action: RTDBResumeAction,
): RTDBResumeLifecycle {
  switch (action.type) {
    case "connection": {
      const next = {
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
      return !action.connected && action.outage === true
        ? graceAfterDrop(next, action.visible, action.browserOnline)
        : next;
    }
    case "reconnect-requested": {
      if (state.reconnectPending) return state;
      const next = {
        ...state,
        connected: false,
        awaitingSnapshot: true,
        outage: true,
        reconnectPending: true,
        resumeGeneration: state.resumeGeneration + 1,
      };
      // Requested only on a visible page with the browser online.
      return next.connectionGeneration > 0 && (next.reconnectGrace === "none" || next.reconnectGrace === "pending")
        ? startGrace(next) : next;
    }
    case "reconnect-cooldown-ended":
      return { ...state, reconnectPending: false };
    case "first-load-timed-out":
      // A first snapshot that never comes (blocked socket, server down) is an
      // outage, not a slow load.
      return state.awaitingSnapshot && !state.outage ? { ...state, outage: true } : state;
    case "snapshot-received":
      return state.connected ? { ...state, awaitingSnapshot: false, outage: false, reconnectGrace: "none" } : state;
    case "page-visible":
      return state.reconnectGrace === "pending" ? startGrace(state) : state;
    case "reconnect-grace-ended":
      return state.reconnectGrace === "running" && action.episode === state.graceEpisode
        ? { ...state, reconnectGrace: "spent" } : state;
  }
}
