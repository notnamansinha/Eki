"use client";

import { useState } from "react";
import { useCollection } from "@/hooks/useCollection";
import { timestampDate, type TimestampValue } from "@/lib/rideHistory";
import { formatServiceTime } from "@/lib/serviceTime";

/** One ride's messages, read-only. Subscribes only while shown; older messages remain accessible. */
export default function RideHistoryMessages({ sessionId }: { sessionId: string }) {
  const [messageLimit, setMessageLimit] = useState(100);
  type HistoricalMessage = {
    id: string; text: string; senderName?: string; from?: string; timestamp: TimestampValue;
  };
  const options = { maxResults: messageLimit, orderByField: "timestamp", orderByDirection: "desc" as const };
  const live = useCollection<HistoricalMessage>(`ride_sessions/${sessionId}/messages`, options);
  const archive = useCollection<HistoricalMessage>(`ride_sessions/${sessionId}/archivedMessages`, options);
  const data = [...new Map([...archive.data, ...live.data].map(message => [message.id, message])).values()]
    .sort((a, b) => (timestampDate(a.timestamp)?.getTime() ?? 0) - (timestampDate(b.timestamp)?.getTime() ?? 0));
  const loading = live.loading || archive.loading, error = live.error ?? archive.error;
  const retry = () => { live.retry(); archive.retry(); };
  return <section className="mt-4 border-t border-ui-line pt-4" aria-label="Ride chat history">
    <h4 className="mb-3 text-xs font-semibold uppercase text-ui-muted">Chat history</h4>
    {loading ? <p role="status">Loading messages…</p> : error ? <div role="alert">Messages unavailable. <button type="button" onClick={retry}>Retry messages</button></div> : <>
      {!data.length && <p className="text-xs text-ui-muted">No messages recorded.</p>}
      <ol className="space-y-2">{data.map(message => <li key={message.id} className="rounded border border-ui-line p-3 text-sm text-ui-ink">
        <p className="text-xs text-ui-muted">{message.senderName || message.from || "Unknown sender"} · {formatServiceTime(message.timestamp)}</p>
        <p className="whitespace-pre-wrap break-words">{message.text}</p>
      </li>)}</ol>
      {(live.data.length === messageLimit || archive.data.length === messageLimit) && <button type="button" className="mt-3 min-h-11 text-sm text-sky-300" onClick={() => setMessageLimit(limit => limit + 100)}>Load older messages</button>}
    </>}
  </section>;
}
