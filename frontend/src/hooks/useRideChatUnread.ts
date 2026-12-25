import { useEffect, useState } from "react";
import { onSnapshot } from "firebase/firestore";
import { getAuthVerificationGeneration, waitForAuth } from "@/lib/authState";
import { rideChatUnreadQuery } from "@/lib/rideChatMessages";
import { recordRealtimeWatch } from "@/lib/telemetryTrace";

interface UnreadState {
  /** The reader and session counted; empty while nothing is watched. */
  scope: string;
  /** Whether the chat is showing this session to the reader. */
  open: boolean;
  /**
   * Messages from others that the reader has had on screen, or that were
   * already there when the listener first synced. Null until that sync.
   * IDs, not a count: at the 10-message window a new message evicts an old one.
   */
  read: ReadonlySet<string> | null;
  /** Messages from others in the latest snapshot. */
  latest: readonly string[];
}

const scopeOf = (sessionId: string, userId: string) =>
  sessionId && userId ? JSON.stringify([userId, sessionId]) : "";

const unwatched = (scope: string, open: boolean): UnreadState =>
  ({ scope, open, read: null, latest: [] });

function withOpen(state: UnreadState, open: boolean): UnreadState {
  // Opening the chat shows every message already there.
  if (!open || state.read === null) return { ...state, open };
  return { ...state, open, read: new Set([...state.read, ...state.latest]) };
}

function withSnapshot(state: UnreadState, latest: readonly string[], fromCache: boolean, historyIsRead: boolean): UnreadState {
  if (state.read === null) {
    // A passenger's history from before the listener synced is not unread; an
    // administrator's unanswered history is, unless it is on screen. A cached
    // snapshot can be partial, so only a server snapshot sets that baseline.
    return { ...state, latest, read: fromCache ? null : new Set(historyIsRead || state.open ? latest : []) };
  }
  return { ...state, latest, read: state.open ? new Set([...state.read, ...latest]) : state.read };
}

/** Who is counting: a passenger on the ride, or an administrator answering its passengers. */
export type RideChatReader = "passenger" | "admin";

/** IDs a reader could still have to read, oldest first. */
function messagesFromOthers(
  messages: readonly { id: string; data: () => { senderId?: unknown; from?: unknown } }[],
  userId: string,
  reader: RideChatReader,
): string[] {
  if (reader === "passenger") return messages.filter(message => message.data().senderId !== userId).map(message => message.id);
  // One administrator's reply answers what came before it for all of them.
  const isAnswer = messages.map(message => message.data().from === "admin");
  return messages.slice(isAnswer.lastIndexOf(true) + 1).map(message => message.id);
}

/**
 * The number of ride chat messages from others that arrived while the chat
 * was closed and have not been on screen since. Messages that arrive while
 * the chat is open are read, and opening the chat reads everything in it.
 *
 * An administrator (`reader` "admin") may open Live Ops after a passenger
 * wrote, so for them messages since the last administrator reply count too,
 * even those sent before the listener attached.
 *
 * The listener stays attached while `sessionId` is set, open or closed, on its
 * own query of the latest 10 messages (enough for 1 to 9 and "9+"), apart from
 * the chat panel's 200-message query, so attaching reads at most 10 documents.
 * Pass only a session the reader may read (a passenger's joined ride, or any open ride for an administrator);
 * an empty `sessionId` or `userId` detaches it and clears the count.
 */
export function useRideChatUnread(
  sessionId: string,
  userId: string,
  chatOpen: boolean,
  reader: RideChatReader = "passenger",
): number {
  const scope = scopeOf(sessionId, userId);
  const [state, setState] = useState(() => unwatched(scope, chatOpen));
  if (state.scope !== scope || state.open !== chatOpen) {
    // Adjusted while rendering, not in an effect, so another session or reader
    // never shows the previous count, even for one frame.
    setState(previous => previous.scope === scope ? withOpen(previous, chatOpen) : unwatched(scope, chatOpen));
  }

  useEffect(() => {
    const watched = scopeOf(sessionId, userId);
    if (!watched) return;
    let active = true;
    let unsubscribe: (() => void) | null = null;
    const authGeneration = getAuthVerificationGeneration();
    const current = () => active && authGeneration === getAuthVerificationGeneration();
    // Attach only after the first auth state resolves, as the chat panel does:
    // a claims-less cached token can get a permission-denied that onSnapshot
    // never retries (see #47 F1).
    void waitForAuth().then(() => {
      if (!current()) return;
      unsubscribe = onSnapshot(rideChatUnreadQuery(sessionId), (snapshot) => {
        if (!current()) return;
        const latest = messagesFromOthers(snapshot.docs, userId, reader);
        setState(previous => previous.scope === watched
          ? withSnapshot(previous, latest, snapshot.metadata.fromCache, reader === "passenger")
          : previous);
      }, (error) => {
        if (current()) console.warn("[Chat] unread listener failed:", error.message);
      });
      recordRealtimeWatch("messages", true);
    });
    return () => {
      active = false;
      if (unsubscribe) recordRealtimeWatch("messages", false);
      unsubscribe?.();
    };
  }, [sessionId, userId, reader]);

  if (state.open || state.read === null) return 0;
  const read = state.read;
  return state.latest.filter(id => !read.has(id)).length;
}
