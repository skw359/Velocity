import { useRef, useEffect, useCallback } from 'react';

// Runs searches over a WebSocket, one at a time. Each has an id that its messages carry, so
// anything late from an earlier search is ignored. onSearchResults(list, isFirst) gets the
// results as they arrive, and onSearchComplete(failed) the ids of drives that couldn't be
// searched, if any; a search cut off by a lost connection starts over when it is back.
export function useWebSocket({ onSearchResults, onSearchComplete, onSearchError }) {
  const wsRef = useRef(null);
  const callbacksRef = useRef({ onSearchResults, onSearchComplete, onSearchError });
  const searchRef = useRef(null); // { id, query, drive, allDrives, hasResults } until it is complete
  const lastIdRef = useRef(0);

  useEffect(() => {
    callbacksRef.current = { onSearchResults, onSearchComplete, onSearchError };
  });

  const sendSearch = useCallback(() => {
    const ws = wsRef.current;
    const search = searchRef.current;
    if (!search || !ws || ws.readyState !== WebSocket.OPEN) return false;
    search.hasResults = false;
    const { id, query, drive, allDrives } = search;
    ws.send(JSON.stringify({ type: 'start_search', id, query, drive, allDrives }));
    return true;
  }, []);

  useEffect(() => {
    // Set on unmount so closing the socket doesn't schedule a reconnect.
    let disposed = false;
    let retryTimer = null;

    const retry = () => {
      if (!disposed) retryTimer = setTimeout(connect, 3000);
    };

    const connect = async () => {
      let ticket;
      try {
        const res = await fetch('/api/search-ticket', { method: 'POST' });
        if (!res.ok) throw new Error(`ticket: ${res.status}`);
        ({ ticket } = await res.json());
      } catch {
        return retry();
      }
      if (disposed) return;

      const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProtocol}//${window.location.host}/?ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wsUrl);

      ws.onopen = () => sendSearch();

      ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        const search = searchRef.current;
        if (!search || message.id !== search.id) return;
        const cbs = callbacksRef.current;
        switch (message.type) {
          case 'search_results':
            cbs.onSearchResults?.(message.data, !search.hasResults);
            search.hasResults = true;
            break;
          case 'search_complete':
            searchRef.current = null;
            if (!search.hasResults) cbs.onSearchResults?.([], true);
            cbs.onSearchComplete?.(message.failed);
            break;
          case 'search_error':
            searchRef.current = null;
            cbs.onSearchError?.(message.message);
            break;
        }
      };

      ws.onclose = retry;

      ws.onerror = () => ws.close();

      wsRef.current = ws;
    };

    connect();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      if (wsRef.current) wsRef.current.close();
    };
  }, [sendSearch]);

  // Searches `drive`, or with allDrives every drive, starting with it. false when there is no
  // connection right now; the search starts once there is.
  const startSearch = useCallback((query, drive, allDrives) => {
    searchRef.current = { id: ++lastIdRef.current, query, drive, allDrives, hasResults: false };
    return sendSearch();
  }, [sendSearch]);

  const stopSearch = useCallback(() => {
    if (!searchRef.current) return;
    searchRef.current = null;
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'stop_search' }));
    }
  }, []);

  return { startSearch, stopSearch };
}
