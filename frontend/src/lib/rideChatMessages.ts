import { collection, limitToLast, orderBy, query } from "firebase/firestore";
import { db } from "@/lib/firebaseFirestore";
import { RIDE_CHAT_PANEL_WINDOW, RIDE_CHAT_UNREAD_WINDOW } from "@/lib/rideChatWindows";

const latestMessages = (sessionId: string, count: number) => query(
  collection(db, "ride_sessions", sessionId, "messages"),
  orderBy("timestamp", "asc"),
  limitToLast(count),
);

/** The open chat panel's window: the latest 200 messages, oldest first. */
export const rideChatMessagesQuery = (sessionId: string) => latestMessages(sessionId, RIDE_CHAT_PANEL_WINDOW);

/**
 * The unread badge's own small window: the latest 10 messages, so attaching the
 * badge for a whole joined ride reads at most 10 documents, not 200. The chat
 * panel keeps its own query; opening it reads its window as it always has.
 */
export const rideChatUnreadQuery = (sessionId: string) => latestMessages(sessionId, RIDE_CHAT_UNREAD_WINDOW);
