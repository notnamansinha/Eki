import { useEffect, useRef } from "react";
// ?joined=1 boards the passenger on the tracked ride, so the workspace offers
// its chat: chat is only for a passenger on board (NEW-5).
const joinOnMount = typeof location !== "undefined" && new URLSearchParams(location.search).get("joined") === "1";
export default function FixturePanel({ sessionId, onJoined }: { sessionId?: string; onJoined?: () => void }) {
  const joined = useRef("");
  useEffect(() => {
    if (!joinOnMount || !sessionId || joined.current === sessionId) return;
    joined.current = sessionId;
    onJoined?.();
  });
  return <div>Isolated map or panel {sessionId || ""}</div>;
}
