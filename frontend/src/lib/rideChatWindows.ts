/**
 * How many ride chat messages each listener holds. Kept free of Firebase
 * imports so the emulator test can assert the same numbers the app queries.
 */
/** The open chat panel: the latest 200 messages of the session. */
export const RIDE_CHAT_PANEL_WINDOW = 200;
/** The unread badge: enough to show 1 to 9 and "9+" (FR-PAS-063). */
export const RIDE_CHAT_UNREAD_WINDOW = 10;
