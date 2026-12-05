import { useEffect, useRef } from "react";
import { io, Socket } from "socket.io-client";

interface UseRealTimeSyncProps {
  onRefresh: () => void;
  token?: string;
}

export function useRealTimeSync({ onRefresh, token }: UseRealTimeSyncProps) {
  const socketRef = useRef<Socket | null>(null);
  const onRefreshRef = useRef(onRefresh);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    // Do not attempt unauthenticated WebSocket connections (server rejects them)
    if (!token) return;

    const socketUrl = window.location.origin;

    const socket = io(socketUrl, {
      auth: { token },
      reconnectionAttempts: 5,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 30_000,
    });
    socketRef.current = socket;

    const triggerRefresh = () => {
      onRefreshRef.current();
    };

    socket.on("vote_cast", triggerRefresh);
    socket.on("election_created", triggerRefresh);
    socket.on("election_updated", triggerRefresh);
    socket.on("election_deleted", triggerRefresh);

    return () => {
      socket.off("vote_cast", triggerRefresh);
      socket.off("election_created", triggerRefresh);
      socket.off("election_updated", triggerRefresh);
      socket.off("election_deleted", triggerRefresh);
      socket.disconnect();
      socketRef.current = null;
    };
  }, [token]);

  return socketRef.current;
}
