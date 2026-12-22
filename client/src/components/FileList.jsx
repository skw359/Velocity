import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppContext } from '../context/AppContext';
import { useQuickAccess } from '../context/QuickAccessContext';
import { fetchWithAuthCheck } from '../api/fetch';
import { saveBlob } from '../utils/download';
import { getFileExtension, getFileCategory, isArchiveItem, joinPath } from '../utils/format';
import { driveTitle } from '../utils/drives';
import { selectionKey } from '../utils/selection';
import { useFileShortcuts } from '../hooks/useFileShortcuts';
import FileItem from './FileItem';
import FileContextMenu from './FileContextMenu';
import FileListHeader from './FileListHeader';

// One shared collator: localeCompare with options builds a new Intl.Collator per comparison,
// which freezes the main thread when sorting thousands of files.
const nameCollator = new Intl.Collator(undefined, { numeric: true });

const ITEMS_PER_PAGE = 100;

export default function FileList({ searchResults, searching, showDrives, startOperation, onNavigateFolder, onPreview, onDelete, onRename, onInfo, onShare, onRequestFiles, onMoveItems, onMassDelete, onMassDownload, onPaste, onFocusSearch, isReadOnly }) {
  const { state, dispatch, longOpStart, longOpStop } = useAppContext();
  const { isPinned, togglePin } = useQuickAccess();

  const enqueueItemOp = useCallback((type, name, path, drive, itemType) => {
    startOperation({
      type,
      destDrive: drive,
      destPath: path,
      items: [{ name, sourceDrive: drive, sourcePath: path, itemType }],
    }).catch(e => { if (!e.handled) alert(e.message); }); // handled: shown in the long-op bar's spot
  }, [startOperation]);

  const beginTransfer = useCallback((mode, name, type, path, drive) => {
    dispatch({ type: 'START_TRANSFER', payload: { mode, items: [{ name, sourcePath: path, sourceDrive: drive }] } });
  }, [dispatch]);
  const handleCopyTo = useCallback((name, type, path, drive) => beginTransfer('copy', name, type, path, drive), [beginTransfer]);
  const handleMoveTo = useCallback((name, type, path, drive) => beginTransfer('move', name, type, path, drive), [beginTransfer]);

  const matchesType = useCallback(
    (item) => state.typeFilter === 'all' || getFileCategory(item) === state.typeFilter,
    [state.typeFilter]
  );

  // Memoized so re-renders (e.g. while leaving a folder) don't re-sort a possibly huge listing.
  const sortedData = useMemo(() => {
    const data = state.fileData;
    if (!data || data.length === 0) return [];
    const matches = (item) => state.typeFilter === 'all' || getFileCategory(item) === state.typeFilter;
    const cmp = (a, b) => {
      switch (state.currentSort) {
        case 'date-desc': return new Date(b.mtime) - new Date(a.mtime);
        case 'date-asc': return new Date(a.mtime) - new Date(b.mtime);
        case 'size-desc': return (b.size ?? -1) - (a.size ?? -1);
        case 'size-asc': return (a.size ?? -1) - (b.size ?? -1);
        case 'type-asc': {
          const extCompare = nameCollator.compare(getFileExtension(a.name), getFileExtension(b.name));
          return extCompare !== 0 ? extCompare : nameCollator.compare(a.name, b.name);
        }
        default: return nameCollator.compare(a.name, b.name);
      }
    };
    const folders = data.filter(item => item.type === 'folder' && matches(item)).sort(cmp);
    const files = data.filter(item => item.type === 'file' && matches(item)).sort(cmp);
    return [...folders, ...files];
  }, [state.fileData, state.currentSort, state.typeFilter]);

  const listClass = `file-list${state.viewMode === 'grid' ? ' view-grid' : ''}`;

  // Everything the list holds under the current filter, including pages not rendered yet.
  const listedItems = state.isSearchMode ? searchResults.filter(matchesType) : sortedData;

  const [menu, setMenu] = useState(null); // { x, y, target } where target is null on empty space
  const closeMenu = useCallback(() => setMenu(null), []);

  const openMenu = (e) => {
    const row = e.target.closest('.file-item');
    if (!row && listedItems.length === 0) return; // nothing to offer: leave the browser's menu
    e.preventDefault();
    const target = row
      ? { name: row.dataset.name, type: row.dataset.type, path: row.dataset.path, drive: row.dataset.drive }
      : null;
    setMenu({ x: e.clientX, y: e.clientY, target });
  };

  const entryOf = ({ name, type, path, drive }) => (state.isSearchMode
    ? { name, type, path, drive }
    : { name, type, path: state.currentPath, drive: state.currentDrive });
  const keyOf = (item) => {
    const { drive, path, name } = entryOf(item);
    return selectionKey(drive, path, name);
  };

  const selectItems = (items) => {
    const selected = new Map(items.map(item => [keyOf(item), entryOf(item)]));
    dispatch({ type: 'SET_SELECTED_ITEMS', payload: selected });
    dispatch({ type: 'SET_LAST_CLICKED_INDEX', payload: -1 });
  };

  const areaRef = useRef(null);

  // The keyboard cursor. Clicking a row moves it there without showing the ring, which only
  // appears once the keyboard is used.
  const [focus, setFocus] = useState({ key: null, shown: false });
  const moveFocus = useCallback((key) => setFocus({ key, shown: true }), []);
  const focusClickedRow = (e) => {
    const row = e.target.closest('.file-item');
    if (row) setFocus({ key: selectionKey(row.dataset.drive, row.dataset.path, row.dataset.name), shown: false });
  };
  const isFocused = (item) => focus.shown && focus.key === keyOf(item);

  useEffect(() => {
    if (focus.shown) areaRef.current.querySelector('.file-item.focused')?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  useFileShortcuts({
    areaRef,
    items: listedItems,
    entryOf,
    focusKey: focus.key,
    moveFocus,
    menuOpen: !!menu,
    isReadOnly,
    selectItems,
    onReveal: (index) => {
      if (!state.isSearchMode && index >= state.currentPage * ITEMS_PER_PAGE) {
        dispatch({ type: 'SET_PAGE', payload: Math.floor(index / ITEMS_PER_PAGE) + 1 });
      }
    },
    onOpen: ({ name, path, drive, type }) => (type === 'folder' ? onNavigateFolder : onPreview)(name, path, drive),
    onRename,
    onDelete,
    onMassDelete,
    onPaste,
    onFocusSearch,
  });
  // The list only spans its rows, so the page's blank space around it is listened to as well.
  useEffect(() => {
    const handler = (e) => {
      const area = areaRef.current;
      if (!area.offsetParent) return; // another page is showing
      if (area.contains(e.target) || e.target.matches('body, .main-container, .content')) openMenu(e);
    };
    document.addEventListener('contextmenu', handler);
    return () => document.removeEventListener('contextmenu', handler);
  });

  useEffect(() => {
    if (state.selectedItems.size === 0) return;
    const handler = (e) => {
      if (e.key !== 'Escape' || !areaRef.current.offsetParent) return;
      if (menu || document.querySelector('.modal-overlay.show')) return;
      if (e.target.closest?.('input:not([type="checkbox"]), textarea, [contenteditable="true"]')) return;
      selectItems([]);
    };
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  });

  const isDragging = !!state.dragItems;
  useEffect(() => {
    if (!isDragging) return;
    const end = () => dispatch({ type: 'SET_DRAG_ITEMS', payload: null });
    // dragend is lost if a refresh removes the dragged row; mouse moves only resume after a drag.
    const endIfReleased = (e) => { if (e.buttons === 0) end(); };
    document.addEventListener('dragend', end);
    document.addEventListener('mousemove', endIfReleased);
    return () => {
      document.removeEventListener('dragend', end);
      document.removeEventListener('mousemove', endIfReleased);
    };
  }, [isDragging, dispatch]);

  const menuEntries = () => {
    const entries = [];
    const { target } = menu;
    if (target) {
      const { name, type, path, drive } = target;
      const readOnly = isReadOnly(drive);
      // Right-clicking inside a multi-selection acts on all of it, otherwise only on that row.
      const count = state.selectedItems.size;
      const isMass = count > 1 && state.selectedItems.has(selectionKey(drive, path, name));
      const suffix = isMass ? ` ${count} items` : '';
      if (!isMass) entries.push({ icon: 'share', label: 'Share', onSelect: () => onShare(name, type, path, drive) });
      if (!isMass && type === 'folder' && !readOnly) {
        entries.push({ icon: 'request', label: 'Request files', onSelect: () => onRequestFiles(name, path, drive) });
      }
      entries.push({
        icon: 'download',
        label: `Download${suffix}`,
        onSelect: isMass ? onMassDownload : () => downloadItem(name, type, path, drive, longOpStart, longOpStop),
      });
      if (!isMass) {
        entries.push({ icon: 'info', label: 'Info', onSelect: () => onInfo(name, path, drive) });
        if (type === 'folder') {
          const pinned = isPinned(drive, joinPath(path, name));
          entries.push({ icon: pinned ? 'unpin' : 'pin', label: pinned ? 'Unpin' : 'Pin', onSelect: () => togglePin(drive, joinPath(path, name)) });
        }
        if (!readOnly) {
          entries.push(
            isArchiveItem(name, type)
              ? { icon: 'extract', label: 'Extract', onSelect: () => enqueueItemOp('extract', name, path, drive) }
              : { icon: 'compress', label: 'Compress', onSelect: () => enqueueItemOp('compress', name, path, drive, type) },
            { icon: 'duplicate', label: 'Create Copy', onSelect: () => enqueueItemOp('duplicate', name, path, drive) },
          );
        }
        entries.push({ icon: 'copyTo', label: 'Copy to', onSelect: () => handleCopyTo(name, type, path, drive) });
      }
      if (!readOnly) {
        if (!isMass) {
          entries.push(
            { icon: 'moveTo', label: 'Move to', onSelect: () => handleMoveTo(name, type, path, drive) },
            { icon: 'rename', label: 'Rename', onSelect: () => onRename(name, path, drive) },
          );
        }
        entries.push({
          icon: 'delete',
          label: `Delete${suffix}`,
          danger: true,
          onSelect: isMass ? onMassDelete : () => onDelete(name, path, drive),
        });
      }
    }
    if (listedItems.length > 0) {
      const allSelected = listedItems.every(item => state.selectedItems.has(keyOf(item)));
      entries.push({
        icon: 'selectAll',
        label: allSelected ? 'Deselect all' : 'Select all',
        onSelect: () => selectItems(allSelected ? [] : listedItems),
      });
    }
    return entries;
  };

  const renderList = () => {
    if (state.isSearchMode) {
      if (listedItems.length === 0 && searching) return <ul className="file-list" id="file-list" />;
      if (listedItems.length === 0) {
        return (
          <>
            <ul className="file-list" id="file-list">
              <div className="empty-state">
                <h3>No results found</h3>
                <p>{state.typeFilter === 'all' ? 'Try a different search term.' : 'No results match this type filter.'}</p>
              </div>
            </ul>
          </>
        );
      }
      return (
        <>
        <FileListHeader />
        <ul className={listClass} id="file-list">
          {listedItems.map((item, i) => (
            <FileItem
              key={keyOf(item)}
              item={item}
              itemPath={item.path}
              drive={item.drive}
              driveLabel={showDrives ? driveTitle(state.availableDrives, item.drive) : undefined}
              isSearch={true}
              focused={isFocused(item)}
              index={i}
              visibleItems={listedItems}
              onNavigateFolder={onNavigateFolder}
              onPreview={onPreview}
              onDelete={onDelete}
              onRename={onRename}
              onInfo={onInfo}
              onExtract={(name, path, drive) => enqueueItemOp('extract', name, path, drive)}
              onCompress={(name, type, path, drive) => enqueueItemOp('compress', name, path, drive, type)}
              onCopy={(name, path, drive) => enqueueItemOp('duplicate', name, path, drive)}
              onCopyTo={handleCopyTo}
              onMoveTo={handleMoveTo}
              onMoveItems={onMoveItems}
              onDownload={(name, type, path, drive) => downloadItem(name, type, path, drive, longOpStart, longOpStop)}
              onShare={onShare}
              onRequestFiles={onRequestFiles}
              readOnly={isReadOnly(item.drive)}
            />
          ))}
        </ul>
        </>
      );
    }

    if (!state.fileData || state.fileData.length === 0) {
      return (
        <>
          <ul className="file-list" id="file-list">
            <div className="empty-state">
              <h3>No files or folders yet</h3>
              <p>Click the + button or drag and drop to add content</p>
            </div>
          </ul>
        </>
      );
    }

    if (sortedData.length === 0) {
      return (
        <ul className="file-list" id="file-list">
          <div className="empty-state">
            <h3>Nothing to show</h3>
            <p>No items in this folder match the selected type.</p>
          </div>
        </ul>
      );
    }

    const visibleData = sortedData.slice(0, state.currentPage * ITEMS_PER_PAGE);
    const hasMore = sortedData.length > state.currentPage * ITEMS_PER_PAGE;

    return (
      <>
        <FileListHeader />
        <ul className={listClass} id="file-list">
          {visibleData.map((item, i) => (
            <FileItem
              key={`${item.name}-${i}`}
              item={item}
              itemPath={state.currentPath}
              drive={state.currentDrive}
              isSearch={false}
              focused={isFocused(item)}
              index={i}
              visibleItems={visibleData}
              onNavigateFolder={onNavigateFolder}
              onPreview={onPreview}
              onDelete={onDelete}
              onRename={onRename}
              onInfo={onInfo}
              onExtract={(name, path, drive) => enqueueItemOp('extract', name, path, drive)}
              onCompress={(name, type, path, drive) => enqueueItemOp('compress', name, path, drive, type)}
              onCopy={(name, path, drive) => enqueueItemOp('duplicate', name, path, drive)}
              onCopyTo={handleCopyTo}
              onMoveTo={handleMoveTo}
              onMoveItems={onMoveItems}
              onDownload={(name, type, path, drive) => downloadItem(name, type, path, drive, longOpStart, longOpStop)}
              onShare={onShare}
              onRequestFiles={onRequestFiles}
              readOnly={isReadOnly(state.currentDrive)}
            />
          ))}
        </ul>
        <div id="load-more-container" style={{ display: hasMore ? 'flex' : 'none' }}>
          <button
            id="load-more-btn"
            className="modal-button modal-button-delete"
            onClick={() => dispatch({ type: 'SET_PAGE', payload: state.currentPage + 1 })}
          >
            Load More
          </button>
        </div>
      </>
    );
  };

  return (
    <div ref={areaRef} onClick={focusClickedRow}>
      {renderList()}
      {menu && <FileContextMenu x={menu.x} y={menu.y} entries={menuEntries()} onClose={closeMenu} />}
    </div>
  );
}

async function downloadItem(name, type, path, drive, longOpStart, longOpStop) {
  const downloadUrl = `/api/download?name=${encodeURIComponent(name)}&path=${encodeURIComponent(path)}&drive=${encodeURIComponent(drive)}`;
  if (type === 'file') {
    window.location.href = downloadUrl;
  } else {
    // One slot per folder so two concurrent zips each keep their own bar entry.
    const opKey = `download:${drive}:${path}/${name}`;
    longOpStart(opKey, `Zipping '${name}'...`);
    try {
      const response = await fetchWithAuthCheck(downloadUrl);
      if (!response.ok) throw new Error(`Download failed: ${await response.text()}`);
      saveBlob(await response.blob(), `${name}.zip`);
    } catch (error) {
      console.error('Download error:', error);
      alert(error.message);
    } finally {
      longOpStop(opKey);
    }
  }
}
