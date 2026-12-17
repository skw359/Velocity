import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { apiGetQuickAccess, apiPinFolder, apiUnpinFolder, apiAddRecentFile, apiRemoveRecentFile } from '../api/fetch';
import { joinPath } from '../utils/format';
import { useAppContext } from './AppContext';

const QuickAccessContext = createContext(null);

// The server lists paths as '/' or '/a/b'; callers may hand in '/a/b/'.
const locationKey = (drive, path) => `${drive}:/${path.split('/').filter(Boolean).join('/')}`;

export function QuickAccessProvider({ children }) {
  const { showOpError } = useAppContext();
  const [data, setData] = useState({ pinned: [], recent: [] });

  // Every response holds the whole list, so only the newest request's answer may land.
  const sentRef = useRef(0);
  const appliedRef = useRef(0);
  const apply = useCallback((request, errorTitle) => {
    const seq = ++sentRef.current;
    return request().then(
      (next) => {
        if (seq < appliedRef.current) return;
        appliedRef.current = seq;
        setData({ pinned: next.pinned || [], recent: next.recent || [] });
      },
      (e) => { if (errorTitle) showOpError(errorTitle, e.message); },
    );
  }, [showOpError]);

  const refresh = useCallback(() => apply(apiGetQuickAccess), [apply]);
  useEffect(() => { apply(apiGetQuickAccess); }, [apply]);

  const pin = useCallback((drive, path) => apply(() => apiPinFolder(drive, path), 'Folder not pinned'), [apply]);
  const unpin = useCallback((drive, path) => apply(() => apiUnpinFolder(drive, path), 'Folder not unpinned'), [apply]);
  // Silent: a file that can't be recorded is no reason to interrupt opening it.
  const recordOpened = useCallback((drive, dir, name) => apply(() => apiAddRecentFile(drive, dir, name)), [apply]);
  const forgetRecent = useCallback((drive, dir, name) => apply(() => apiRemoveRecentFile(drive, joinPath(dir, name)), 'Recent files not updated'), [apply]);
  const clearRecent = useCallback(() => apply(() => apiRemoveRecentFile(), 'Recent files not cleared'), [apply]);

  const pinnedKeys = useMemo(() => new Set(data.pinned.map(p => locationKey(p.drive, p.path))), [data.pinned]);
  const isPinned = useCallback((drive, path) => pinnedKeys.has(locationKey(drive, path)), [pinnedKeys]);
  const togglePin = useCallback((drive, path) => (isPinned(drive, path) ? unpin(drive, path) : pin(drive, path)), [isPinned, pin, unpin]);

  const value = useMemo(() => ({
    ...data, refresh, pin, unpin, togglePin, isPinned, recordOpened, forgetRecent, clearRecent,
  }), [data, refresh, pin, unpin, togglePin, isPinned, recordOpened, forgetRecent, clearRecent]);

  return <QuickAccessContext.Provider value={value}>{children}</QuickAccessContext.Provider>;
}

// Kept beside its provider; editing this file does a full reload instead of a fast refresh.
// eslint-disable-next-line react-refresh/only-export-components
export function useQuickAccess() {
  const ctx = useContext(QuickAccessContext);
  if (!ctx) throw new Error('useQuickAccess must be used within QuickAccessProvider');
  return ctx;
}
