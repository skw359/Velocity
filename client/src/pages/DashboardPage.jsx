import { useEffect, useCallback, useRef, useState } from 'react';
import { useMatch, useNavigate } from 'react-router-dom';
import { AppProvider, useAppContext } from '../context/AppContext';
import { StatsProvider } from '../context/StatsContext';
import { QuickAccessProvider, useQuickAccess } from '../context/QuickAccessContext';
import { useWebSocket } from '../hooks/useWebSocket';
import { usePolling, useLoadStorage } from '../hooks/usePolling';
import { useOperations } from '../hooks/useOperations';
import { useUpload, traverseFileTree } from '../hooks/useUpload';
import { usePasteUpload } from '../hooks/usePasteUpload';
import { apiListFiles, apiGetDrives, apiCheckConflicts, apiDownloadMultiple } from '../api/fetch';
import { cancelBackgroundTasks } from '../utils/requestQueue';
import { saveBlob } from '../utils/download';
import { isArchiveItem, joinPath } from '../utils/format';
import { applyConflictResolutions, samePath } from '../utils/conflicts';
import { driveTitle } from '../utils/drives';
import Header from '../components/Header';
import NavBar from '../components/NavBar';
import Breadcrumb from '../components/Breadcrumb';
import FileList from '../components/FileList';
import UtilityBar from '../components/UtilityBar';
import TransferBar from '../components/TransferBar';
import FloatingActions from '../components/FloatingActions';
import DropZone from '../components/DropZone';
import LongOpStatusBar from '../components/LongOpStatusBar';
import GlobalLoader from '../components/GlobalLoader';
import DeleteModal from '../components/modals/DeleteModal';
import CreateFolderModal from '../components/modals/CreateFolderModal';
import CreateFileModal from '../components/modals/CreateFileModal';
import RenameModal from '../components/modals/RenameModal';
import InfoModal from '../components/modals/InfoModal';
import PreviewModal from '../components/modals/PreviewModal';
import ShareModal from '../components/modals/ShareModal';
import ConflictModal from '../components/modals/ConflictModal';
import SettingsPage from './SettingsPage';
import TrashPage from './TrashPage';
import DiskUsagePage from './DiskUsagePage';
import '../styles/global.css';

// Deepest folder holding every path, e.g. /A/B and /A/C -> /A.
function commonFolder(paths) {
  const split = paths.map(p => p.split('/').filter(s => s));
  const common = [];
  for (let i = 0; split.every(s => i < s.length && s[i] === split[0][i]); i++) common.push(split[0][i]);
  return `/${common.join('/')}`;
}

const SCOPE_KEY = 'velocity-search-scope';
// Typing pauses this long before it is searched for.
const TYPING_PAUSE_MS = 200;
const MIN_TYPED_CHARS = 2;
// Most searches finish before a status bar would be of any use.
const SLOW_SEARCH_MS = 500;

const PAGE_TITLES = { settings: 'Settings', trash: 'Trash', disk: 'Disk usage' };

function DashboardContent({ account, onAccountChange }) {
  const isSettingsPage = !!useMatch('/app/settings');
  const isTrashPage = !!useMatch('/app/trash');
  const isDiskPage = !!useMatch('/app/disk');
  const routePage = isSettingsPage ? 'settings' : isTrashPage ? 'trash' : isDiskPage ? 'disk' : 'files';
  const navigate = useNavigate();
  const { state, dispatch, longOpStart, longOpStop, showOpError } = useAppContext();
  const { loadStorageInfo } = useLoadStorage();
  const { recordOpened, refresh: refreshQuickAccess } = useQuickAccess();
  usePolling();

  // Every view stays mounted and a `hidden` flip can't animate, so shownPage lags the route by one fade-out.
  const [shownPage, setShownPage] = useState(routePage);
  const [pageFading, setPageFading] = useState(false);
  const settingsVisible = shownPage === 'settings';
  const trashVisible = shownPage === 'trash';
  const diskVisible = shownPage === 'disk';
  const filesVisible = shownPage === 'files';

  useEffect(() => {
    if (routePage === shownPage) return;
    setPageFading(true);
    const swap = setTimeout(() => {
      setShownPage(routePage);
      // Give the un-hidden page a frame to lay out before it fades in.
      requestAnimationFrame(() => requestAnimationFrame(() => setPageFading(false)));
    }, 250); // matches .content's 0.25s opacity transition
    return () => clearTimeout(swap);
  }, [routePage, shownPage]);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [allDrives, setAllDrives] = useState(() => localStorage.getItem(SCOPE_KEY) !== 'drive');
  // What was last searched for, so a pause that changed nothing isn't searched again.
  const searchedRef = useRef('');
  const typingTimerRef = useRef(null);
  const slowSearchTimerRef = useRef(null);
  const topLoaderRef = useRef(null);
  const contentRef = useRef(null);
  const fileInputRef = useRef(null);
  const searchInputRef = useRef(null);
  const loadAbortRef = useRef(null);

  const [deleteModal, setDeleteModal] = useState({ show: false, name: '', path: '', drive: 'internal', isMass: false });
  const [folderModal, setFolderModal] = useState(false);
  const [fileModal, setFileModal] = useState(false);
  const [renameModal, setRenameModal] = useState({ show: false, name: '', path: '', drive: 'internal' });
  const [infoModal, setInfoModal] = useState({ show: false, name: '', path: '', drive: 'internal' });
  const [previewModal, setPreviewModal] = useState({ show: false, name: '', path: '', drive: 'internal' });
  const [shareModal, setShareModal] = useState({ show: false, name: '', type: 'file', path: '', drive: 'internal' });
  const [conflictModal, setConflictModal] = useState({ show: false, conflicts: [], entries: [], existingNames: [], drive: 'internal', path: '/' });
  const [transferConflict, setTransferConflict] = useState({ show: false, conflicts: [], mode: 'copy', items: [], destPath: '/', destDrive: 'internal', fromBar: false, autoDecisions: {} });

  const onSearchResults = useCallback((list, isFirst) => {
    // The previous results stay up until there is something to replace them with.
    setSearchResults(prev => (isFirst ? list : [...prev, ...list]));
  }, []);

  const endSearch = useCallback(() => {
    clearTimeout(slowSearchTimerRef.current);
    setSearching(false);
    longOpStop('search');
  }, [longOpStop]);

  const onSearchError = useCallback((message) => {
    endSearch();
    showOpError('Search failed', message);
  }, [endSearch, showOpError]);

  const onSearchComplete = useCallback((failed) => {
    endSearch();
    if (failed) showOpError('Some drives could not be searched', failed.map(id => driveTitle(state.availableDrives, id)).join(', '));
  }, [endSearch, showOpError, state.availableDrives]);

  const { startSearch, stopSearch } = useWebSocket({
    onSearchResults,
    onSearchComplete,
    onSearchError,
  });

  useEffect(() => {
    dispatch({ type: 'SET_SEARCH_RESULT_COUNT', payload: searchResults.length });
  }, [searchResults, dispatch]);

  useEffect(() => () => {
    clearTimeout(typingTimerRef.current);
    clearTimeout(slowSearchTimerRef.current);
  }, []);

  const loadFiles = useCallback(async () => {
    dispatch({ type: 'SET_SEARCH_MODE', payload: false });
    dispatch({ type: 'SET_SELECTED_ITEMS', payload: new Map() });
    dispatch({ type: 'SET_LAST_CLICKED_INDEX', payload: -1 });
    clearTimeout(typingTimerRef.current);
    searchedRef.current = '';
    stopSearch();
    endSearch();
    setSearchQuery('');
    setSearchResults([]);
    if (searchInputRef.current) searchInputRef.current.value = '';

    // Cancel the previous folder's pending work so the new request isn't queued behind it
    // and a late response can't overwrite this one.
    cancelBackgroundTasks();
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const path = state.currentPath;
    const drive = state.currentDrive;

    const tl = topLoaderRef.current;
    if (tl) {
      tl.style.transition = 'none';
      tl.style.transform = 'scaleX(0)';
      tl.style.opacity = '1';
      // Force a reflow so the reset is committed before the grow animation.
      void tl.offsetWidth;
      tl.style.transition = 'transform 0.5s cubic-bezier(0.4, 0, 0.2, 1)';
      tl.style.transform = 'scaleX(0.70)';
      setTimeout(() => {
        const currentScale = parseFloat(tl.style.transform.replace(/scaleX\(|\)/, ''));
        if (currentScale < 0.95) {
          tl.style.transition = 'transform 15s linear';
          tl.style.transform = 'scaleX(0.85)';
        }
      }, 500);
    }

    // Fade out while the fetch runs; content swaps only after the full fade-out.
    const cd = contentRef.current;
    if (cd) cd.classList.add('fading');
    const fadeOut = new Promise(r => setTimeout(r, 250)); // matches .content's 0.25s opacity transition

    try {
      const data = await apiListFiles(path, drive, controller.signal);
      if (controller.signal.aborted) return; // a newer navigation superseded this load
      await fadeOut;
      if (controller.signal.aborted) return;
      dispatch({ type: 'SET_FILE_DATA', payload: data || [] });
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') return;
      console.error('Error loading files:', error);
      await fadeOut;
      if (controller.signal.aborted) return;
      dispatch({ type: 'SET_FILE_DATA', payload: [] });
    } finally {
      // A superseded load must leave the newer load's animation untouched.
      if (!controller.signal.aborted) {
        if (tl) {
          tl.style.transition = 'transform 0.1s ease-in';
          tl.style.transform = 'scaleX(1)';
          setTimeout(() => {
            tl.style.transition = 'opacity 0.4s ease-out';
            tl.style.opacity = '0';
          }, 100);
        }
        if (cd) cd.classList.remove('fading');
        setTimeout(() => {
          if (tl) {
            tl.style.transition = 'none';
            tl.style.transform = 'scaleX(0)';
          }
        }, 500);
      }
    }
  }, [state.currentPath, state.currentDrive, dispatch, stopSearch, endSearch]);

  // Bumped whenever files may have changed, so the disk usage page measures again.
  const [diskRefreshKey, setDiskRefreshKey] = useState(0);
  const refreshOperationsRef = useRef(null);
  const refreshAfterUpload = useCallback(() => {
    loadFiles();
    setDiskRefreshKey(k => k + 1);
    loadStorageInfo();
    // Operations are only polled every 2s; refresh now so the bar doesn't briefly
    // fall back to the last polled figure after the upload has finished.
    refreshOperationsRef.current?.();
  }, [loadFiles, loadStorageInfo]);

  const { addEntries: uploadEntries } = useUpload(refreshAfterUpload);

  const performSearch = useCallback((query, everywhere = allDrives) => {
    clearTimeout(typingTimerRef.current);
    if (!query) {
      loadFiles();
      return;
    }

    searchedRef.current = query;
    setSearchQuery(query);
    setSearching(true);
    dispatch({ type: 'SET_SEARCH_MODE', payload: true });
    dispatch({ type: 'SET_SELECTED_ITEMS', payload: new Map() });
    dispatch({ type: 'SET_LAST_CLICKED_INDEX', payload: -1 });

    const connected = startSearch(query, state.currentDrive, everywhere);
    clearTimeout(slowSearchTimerRef.current);
    slowSearchTimerRef.current = setTimeout(() => {
      const message = connected ? `Searching for '${query}'...` : 'Search is reconnecting...';
      dispatch({ type: 'SET_LOCAL_OP', payload: { key: 'search', message, showCancel: false, showUploadInfo: false } });
    }, SLOW_SEARCH_MS);
  }, [dispatch, state.currentDrive, allDrives, startSearch, loadFiles]);

  // A pause can outlast the render its search was typed in.
  const performSearchRef = useRef(performSearch);
  useEffect(() => { performSearchRef.current = performSearch; });

  const handleSearchTyping = useCallback((query) => {
    clearTimeout(typingTimerRef.current);
    if (!query) {
      performSearchRef.current('');
    } else if (query !== searchedRef.current && query.length >= MIN_TYPED_CHARS) {
      typingTimerRef.current = setTimeout(() => performSearchRef.current(query), TYPING_PAUSE_MS);
    }
  }, []);

  const changeSearchScope = (everywhere) => {
    if (everywhere === allDrives) return;
    setAllDrives(everywhere);
    localStorage.setItem(SCOPE_KEY, everywhere ? 'all' : 'drive');
    // What is typed may be newer than what was last searched for.
    performSearch(searchInputRef.current?.value.trim() || searchQuery, everywhere);
  };

  // A finished operation may have changed the current folder, so refresh the view.
  const handleOpComplete = useCallback(() => {
    if (state.isSearchMode && searchQuery) performSearch(searchQuery);
    else loadFiles();
    loadStorageInfo();
    setDiskRefreshKey(k => k + 1);
    // A rename, move or delete may have moved or removed a pinned folder.
    refreshQuickAccess();
  }, [state.isSearchMode, searchQuery, performSearch, loadFiles, loadStorageInfo, refreshQuickAccess]);
  const { startOperation, trackOperation, refreshOperations, clientId } = useOperations({ onComplete: handleOpComplete });
  // refreshAfterUpload is defined before useOperations (it feeds useUpload), so it
  // reaches the refresher through a ref.
  useEffect(() => { refreshOperationsRef.current = refreshOperations; }, [refreshOperations]);

  // Drives may have been plugged in or removed since the page loaded.
  const refreshDrives = useCallback(() => {
    apiGetDrives().then((drives) => dispatch({ type: 'SET_DRIVES', payload: drives }), () => {});
  }, [dispatch]);

  useEffect(() => {
    (async () => {
      try {
        const drives = await apiGetDrives();
        dispatch({ type: 'SET_DRIVES', payload: drives });
      } catch {
        dispatch({ type: 'SET_DRIVES', payload: [{ id: 'internal', label: 'Internal Storage', type: 'internal' }] });
      }
      loadStorageInfo();
    })();
  }, []);

  useEffect(() => {
    loadFiles();
  }, [state.currentPath, state.currentDrive]);

  const switchDrive = useCallback((driveId) => {
    // Already at its root: nothing would change, so leave a search by reloading.
    if (state.isSearchMode && driveId === state.currentDrive && state.currentPath === '/') loadFiles();
    dispatch({ type: 'SET_DRIVE', payload: driveId });
    loadStorageInfo(driveId);
  }, [dispatch, loadStorageInfo, loadFiles, state.isSearchMode, state.currentDrive, state.currentPath]);

  const navigateToPath = useCallback((path) => {
    dispatch({ type: 'SET_PATH', payload: path });
  }, [dispatch]);

  const showInFiles = useCallback((path, drive) => {
    if (drive !== state.currentDrive) switchDrive(drive);
    navigateToPath(path);
    navigate('/app');
  }, [state.currentDrive, switchDrive, navigateToPath, navigate]);

  const openPreview = useCallback((name, path, drive) => {
    setPreviewModal({ show: true, name, path, drive });
    recordOpened(drive, path, name);
  }, [recordOpened]);

  const isCurrentFolder = (drive, path) => drive === state.currentDrive && path === state.currentPath;

  const openFolder = (name, basePath, drive) => {
    const path = joinPath(basePath, name);
    if (isCurrentFolder(drive, path)) {
      loadFiles(); // a search found the folder it was started in
      return;
    }
    if (drive !== state.currentDrive) switchDrive(drive);
    navigateToPath(path);
  };

  const openPinnedFolder = (drive, path) => {
    // Already here: showInFiles would change nothing, so leave a search by reloading.
    if (isCurrentFolder(drive, path)) {
      if (state.isSearchMode) loadFiles();
      navigate('/app');
      return;
    }
    showInFiles(path, drive);
  };

  // The preview gathers its gallery from the listed rows, so a file elsewhere opens only
  // once its folder has loaded.
  const pendingPreviewRef = useRef(null);
  const openRecentFile = (drive, dir, name) => {
    navigate('/app');
    if (isCurrentFolder(drive, dir)) {
      openPreview(name, dir, drive);
      return;
    }
    pendingPreviewRef.current = { drive, dir, name, listing: state.fileData };
    showInFiles(dir, drive);
  };

  useEffect(() => {
    // The next listing is the file's folder; anything else means the user went elsewhere.
    const pending = pendingPreviewRef.current;
    if (!pending || pending.listing === state.fileData) return;
    pendingPreviewRef.current = null;
    if (pending.drive === state.currentDrive && pending.dir === state.currentPath) openPreview(pending.name, pending.dir, pending.drive);
  }, [state.fileData, state.currentDrive, state.currentPath, openPreview]);

  const processAndUploadEntries = useCallback(async (items) => {
    if (!items || items.length === 0) return;
    let fileEntries = [];
    try {
      if (items[0] && items[0].webkitGetAsEntry) {
        const promises = Array.from(items).map(item => traverseFileTree(item.webkitGetAsEntry()));
        const results = await Promise.all(promises);
        fileEntries = results.flat();
      } else {
        fileEntries = Array.from(items).map(file => ({ file, path: file.webkitRelativePath || file.name }));
      }
    } catch (e) {
      console.error(e);
      alert('Could not process items.');
      return;
    }
    if (fileEntries.length === 0) return;

    const drive = state.currentDrive;
    const path = state.currentPath;

    // Let the user resolve top-level name collisions instead of silently overwriting.
    const topNames = [...new Set(fileEntries.map(e => e.path.split('/')[0]))];
    let conflicts = [];
    let existingNames = [];
    try {
      const result = await apiCheckConflicts(path, drive, topNames);
      conflicts = result.conflicts || [];
      existingNames = result.existingNames || [];
    } catch (err) {
      // Uploading anyway would replace same-named items without asking.
      console.error('Conflict check failed:', err);
      showOpError('Upload not started', 'Could not check this folder for files with the same names. Try again.');
      return;
    }

    if (conflicts.length === 0) {
      uploadEntries(fileEntries, drive, path);
      return;
    }
    setConflictModal({ show: true, conflicts, entries: fileEntries, existingNames, drive, path });
  }, [state.currentDrive, state.currentPath, uploadEntries, showOpError]);

  usePasteUpload(filesVisible, processAndUploadEntries);

  const handleConflictResolve = useCallback((decisions) => {
    const { entries, existingNames, drive, path } = conflictModal;
    setConflictModal(prev => ({ ...prev, show: false }));

    const { finalEntries, toDelete } = applyConflictResolutions(entries, decisions, existingNames);

    if (finalEntries.length) {
      // The uploader moves replaced items to the trash itself (handling file<->folder type
      // changes), only after the server confirms the upload fits.
      uploadEntries(finalEntries, drive, path, { replace: toDelete });
    } else {
      refreshAfterUpload();
    }
  }, [conflictModal, uploadEntries, refreshAfterUpload]);

  const handleConflictCancel = useCallback(() => {
    setConflictModal(prev => ({ ...prev, show: false }));
  }, []);

  const handleRefresh = useCallback(async () => {
    if (state.isSearchMode && searchQuery) {
      performSearch(searchQuery);
    } else {
      await loadFiles();
    }
    loadStorageInfo();
    setDiskRefreshKey(k => k + 1);
  }, [state.isSearchMode, searchQuery, performSearch, loadFiles, loadStorageInfo]);

  const handleTransferCancel = useCallback(() => {
    dispatch({ type: 'CANCEL_TRANSFER' });
  }, [dispatch]);

  // decisions: { [name]: 'replace' | 'skip' | 'rename' }; a name without one has no clash.
  const runTransfer = useCallback(async ({ mode, items, destPath, destDrive, fromBar }, decisions = {}) => {
    const toRun = items.filter(item => decisions[item.name] !== 'skip');
    if (fromBar) dispatch({ type: 'CANCEL_TRANSFER' });
    if (toRun.length === 0) {
      handleRefresh();
      return;
    }

    try {
      await startOperation({
        type: mode,
        destPath,
        destDrive,
        items: toRun.map(item => ({
          name: item.name,
          sourceDrive: item.sourceDrive,
          sourcePath: item.sourcePath,
          conflict: decisions[item.name],
        })),
      });
    } catch (e) {
      // A refusal (space, drive access) is already shown in the long-op bar's spot.
      if (!e.handled) alert(`Could not start ${mode === 'copy' ? 'copy' : 'move'}: ${e.message}`);
    }
  }, [dispatch, startOperation, handleRefresh]);

  // fromBar: started from the "Copy to" / "Move to" bar, which closes once this is settled.
  const prepareTransfer = useCallback(async ({ mode, items: requested, destPath, destDrive, fromBar = false }) => {
    // Moving an item into its own folder is a no-op.
    let items = requested;
    if (mode === 'move') {
      items = items.filter(it => !(it.sourceDrive === destDrive && samePath(it.sourcePath, destPath)));
      if (items.length === 0) {
        if (fromBar) dispatch({ type: 'CANCEL_TRANSFER' });
        return;
      }
    }
    const transfer = { mode, items, destPath, destDrive, fromBar };

    let conflicts = [];
    try {
      const result = await apiCheckConflicts(destPath, destDrive, items.map(it => it.name));
      conflicts = result.conflicts || [];
    } catch (err) {
      console.error('Transfer conflict check failed:', err);
      showOpError(`${mode === 'copy' ? 'Copy' : 'Move'} not started`, 'Could not check this folder for items with the same names. Try again.');
      return;
    }

    // A same-folder copy clashes with itself; treat it as a deliberate duplicate (rename).
    const autoDecisions = {};
    if (mode === 'copy') {
      for (const it of items) {
        if (it.sourceDrive === destDrive && samePath(it.sourcePath, destPath)) {
          autoDecisions[it.name] = 'rename';
        }
      }
    }
    const promptable = conflicts.filter(c => !(c.name in autoDecisions));

    if (promptable.length === 0) {
      runTransfer(transfer, autoDecisions);
      return;
    }
    setTransferConflict({ show: true, conflicts: promptable, ...transfer, autoDecisions });
  }, [dispatch, runTransfer, showOpError]);

  const handleTransferConfirm = useCallback(() => {
    const op = state.transferOp;
    if (!op || op.items.length === 0) return;
    prepareTransfer({ ...op, destPath: state.currentPath, destDrive: state.currentDrive, fromBar: true });
  }, [state.transferOp, state.currentPath, state.currentDrive, prepareTransfer]);

  const handleItemsDropped = useCallback((items, destPath, destDrive) => {
    prepareTransfer({
      mode: 'move',
      items: items.map(({ name, path, drive }) => ({ name, sourcePath: path, sourceDrive: drive })),
      destPath,
      destDrive,
    });
  }, [prepareTransfer]);

  const handleTransferConflictResolve = useCallback((decisions) => {
    setTransferConflict(prev => ({ ...prev, show: false }));
    runTransfer(transferConflict, { ...transferConflict.autoDecisions, ...decisions });
  }, [transferConflict, runTransfer]);

  const handleTransferConflictCancel = useCallback(() => {
    setTransferConflict(prev => ({ ...prev, show: false }));
    if (transferConflict.fromBar) dispatch({ type: 'CANCEL_TRANSFER' });
  }, [transferConflict.fromBar, dispatch]);

  // Snapshot the selection now; START_TRANSFER clears it.
  const beginMassTransfer = useCallback((mode) => {
    if (state.selectedItems.size === 0) return;
    const items = Array.from(state.selectedItems.values(), ({ name, path, drive }) => ({
      name,
      sourcePath: path,
      sourceDrive: drive,
    }));
    dispatch({ type: 'START_TRANSFER', payload: { mode, items } });
  }, [state.selectedItems, dispatch]);

  const handleMassDownload = useCallback(async () => {
    if (state.selectedItems.size === 0) return;
    const items = Array.from(state.selectedItems.values(), ({ name, path, drive }) => ({ name, path, drive }));
    // Named after the folder the items share; search results can span folders.
    const sharedPath = items.every(it => it.path === items[0].path) ? items[0].path : null;
    const zipName = (sharedPath && sharedPath.split('/').filter(p => p).pop()) || 'download';
    const opKey = `download-multiple:${Date.now()}`;
    longOpStart(opKey, `Zipping ${items.length} items...`);
    try {
      saveBlob(await apiDownloadMultiple(items), `${zipName}.zip`);
    } catch (error) {
      console.error('Download error:', error);
      alert(error.detail || error.message);
    } finally {
      longOpStop(opKey);
    }
  }, [state.selectedItems, longOpStart, longOpStop]);

  const handleMassInfo = useCallback(() => {
    const items = Array.from(state.selectedItems.values(), ({ name, path, drive }) => ({ name, path, drive }));
    if (items.length > 0) setInfoModal({ show: true, items });
  }, [state.selectedItems]);

  const handleMassShare = useCallback(() => {
    const entries = Array.from(state.selectedItems.values());
    if (entries.length === 1) {
      const { name, type, path, drive } = entries[0];
      setShareModal({ show: true, name, type, path, drive });
    } else if (entries.length > 1) {
      setShareModal({ show: true, items: entries.map(({ name, path, drive }) => ({ name, path, drive })) });
    }
  }, [state.selectedItems]);

  // One operation over the selected items `applies` keeps. Most types process each item in its
  // own folder; a multi-item compress writes its one archive to destPath, the folder they share
  // (those on the first item's drive, when they are on several).
  const runSelectionOp = useCallback(async (type, applies = () => true) => {
    const items = Array.from(state.selectedItems.values(), ({ name, path, drive, type }) => ({
      name,
      sourcePath: path,
      sourceDrive: drive,
      itemType: type,
    })).filter(applies);
    if (items.length === 0) return;
    const destDrive = items[0].sourceDrive;
    const destPath = commonFolder(items.filter(it => it.sourceDrive === destDrive).map(it => it.sourcePath));
    try {
      await startOperation({ type, destDrive, destPath, items });
      dispatch({ type: 'SET_SELECTED_ITEMS', payload: new Map() });
    } catch (e) {
      if (!e.handled) alert(e.message); // handled: shown in the long-op bar's spot
    }
  }, [state.selectedItems, startOperation, dispatch]);

  const openMassDelete = () => setDeleteModal({ show: true, name: '', path: '', drive: '', isMass: true });
  // Only external drives can be read-only; the server enforces it either way.
  const isReadOnly = (drive) => drive !== 'internal' && account?.externalDrives === 'ro';
  const hasSeveralDrives = state.availableDrives.length > 1;

  return (
    <>
      <Header onRefresh={handleRefresh} onOpenFolder={openPinnedFolder} onOpenFile={openRecentFile} />
      <div className="main-container">
        <div className="top-loader" ref={topLoaderRef}></div>
        {/* The chrome swaps mid-crossfade, while the content is transparent. */}
        <NavBar
          searchInputRef={searchInputRef}
          onSearch={performSearch}
          onType={handleSearchTyping}
          onSearchFocus={refreshDrives}
          searchPlaceholder={!hasSeveralDrives ? 'Search everything...'
            : allDrives ? 'Search all drives...'
              : `Search ${driveTitle(state.availableDrives, state.currentDrive)}...`}
          onSwitchDrive={switchDrive}
          otherPage={!filesVisible}
          settingsPage={settingsVisible || diskVisible}
        />
        <Breadcrumb
          onNavigate={navigateToPath}
          onMoveItems={handleItemsDropped}
          allDrives={allDrives}
          onAllDrivesChange={changeSearchScope}
          isSearchMode={state.isSearchMode}
          searching={searching}
          searchResultCount={state.searchResultCount}
          searchQuery={searchQuery}
          pageTitle={PAGE_TITLES[shownPage]}
          parentPage={diskVisible ? { title: PAGE_TITLES.settings, to: '/app/settings' } : null}
        />
        <LongOpStatusBar />
        {/* Retain every view so navigation preserves search and transfers. */}
        <div className={`content settings-content${pageFading ? ' fading' : ''}`} hidden={!settingsVisible}>
          <SettingsPage account={account} onAccountChange={onAccountChange} active={settingsVisible && !pageFading} />
        </div>
        <div className={`content settings-content${pageFading ? ' fading' : ''}`} hidden={!trashVisible}>
          <TrashPage active={trashVisible && !pageFading} onChanged={handleOpComplete} />
        </div>
        <div className={`content settings-content${pageFading ? ' fading' : ''}`} hidden={!diskVisible}>
          <DiskUsagePage
            active={diskVisible && !pageFading}
            account={account}
            refreshKey={diskRefreshKey}
            clientId={clientId}
            onDelete={(name, path, drive) => setDeleteModal({ show: true, name, path, drive, isMass: false })}
            onOperation={trackOperation}
            onShowInFiles={showInFiles}
          />
        </div>
        <div className={`content${pageFading ? ' fading' : ''}`} ref={contentRef} hidden={!filesVisible}>
          <TransferBar onConfirm={handleTransferConfirm} onCancel={handleTransferCancel} />
          <UtilityBar
            onMassDelete={openMassDelete}
            onMassShare={handleMassShare}
            onMassDownload={handleMassDownload}
            onMassInfo={handleMassInfo}
            onMassExtract={() => runSelectionOp('extract', it => isArchiveItem(it.name, it.itemType))}
            onMassCompress={() => runSelectionOp('compress')}
            onMassDuplicate={() => runSelectionOp('duplicate')}
            onMassCopyTo={() => beginMassTransfer('copy')}
            onMassMoveTo={() => beginMassTransfer('move')}
          />
          <FileList
            searchResults={searchResults}
            searching={searching}
            showDrives={allDrives && hasSeveralDrives}
            startOperation={startOperation}
            onNavigateFolder={openFolder}
            onPreview={openPreview}
            onDelete={(name, path, drive) => setDeleteModal({ show: true, name, path, drive, isMass: false })}
            onRename={(name, path, drive) => setRenameModal({ show: true, name, path, drive })}
            onInfo={(name, path, drive) => setInfoModal({ show: true, name, path, drive })}
            onShare={(name, type, path, drive) => setShareModal({ show: true, name, type, path, drive })}
            onRequestFiles={(name, path, drive) => setShareModal({ show: true, name, type: 'folder', path, drive, kind: 'request' })}
            onMoveItems={handleItemsDropped}
            onRefresh={loadFiles}
            onRefreshStorage={loadStorageInfo}
            onMassDelete={openMassDelete}
            onMassDownload={handleMassDownload}
            onPaste={handleTransferConfirm}
            onFocusSearch={() => { searchInputRef.current?.focus(); searchInputRef.current?.select(); }}
            isReadOnly={isReadOnly}
          />
        </div>
        {filesVisible && <FloatingActions
          onCreateFolder={() => setFolderModal(true)}
          onCreateFile={() => setFileModal(true)}
          onUpload={() => fileInputRef.current?.click()}
        />}
        {filesVisible && <DropZone onDrop={processAndUploadEntries} />}
        <input
          type="file"
          className="file-input"
          ref={fileInputRef}
          multiple
          onChange={(e) => processAndUploadEntries(e.target.files)}
        />
      </div>

      <DeleteModal
        {...deleteModal}
        selectedItems={state.selectedItems}
        startOperation={startOperation}
        onClose={() => setDeleteModal({ ...deleteModal, show: false })}
      />
      <CreateFolderModal
        show={folderModal}
        startOperation={startOperation}
        onClose={() => setFolderModal(false)}
      />
      <CreateFileModal
        show={fileModal}
        startOperation={startOperation}
        onClose={() => setFileModal(false)}
      />
      <RenameModal
        {...renameModal}
        startOperation={startOperation}
        onClose={() => setRenameModal({ ...renameModal, show: false })}
      />
      <InfoModal
        {...infoModal}
        onClose={() => setInfoModal({ ...infoModal, show: false })}
      />
      <PreviewModal
        {...previewModal}
        onClose={() => setPreviewModal({ ...previewModal, show: false })}
      />
      <ShareModal
        {...shareModal}
        onClose={() => setShareModal({ ...shareModal, show: false })}
      />
      <ConflictModal
        show={conflictModal.show}
        conflicts={conflictModal.conflicts}
        onResolve={handleConflictResolve}
        onCancel={handleConflictCancel}
      />
      <ConflictModal
        show={transferConflict.show}
        conflicts={transferConflict.conflicts}
        onResolve={handleTransferConflictResolve}
        onCancel={handleTransferConflictCancel}
        cancelLabel={transferConflict.mode === 'copy' ? 'Cancel copy' : 'Cancel move'}
      />
      <GlobalLoader />
    </>
  );
}

export default function DashboardPage({ account, onAccountChange }) {
  return (
    <AppProvider>
      <StatsProvider>
        <QuickAccessProvider>
          <DashboardContent account={account} onAccountChange={onAccountChange} />
        </QuickAccessProvider>
      </StatsProvider>
    </AppProvider>
  );
}
