import { useState, useEffect, useCallback, useRef } from 'react';
import { useAppContext } from '../context/AppContext';
import { useQuickAccess } from '../context/QuickAccessContext';
import { apiGetSize } from '../api/fetch';
import { scheduleBackgroundTask } from '../utils/requestQueue';
import { selectionKey } from '../utils/selection';
import { childPath, startItemDrag } from '../utils/itemDrag';
import { useMoveTarget } from '../hooks/useMoveTarget';
import { formatBytes, formatDate, getFileExtension, imageExtensions, audioExtensions, videoExtensions, movExtensions, pdfExtensions, archiveExtensions, rawImageExtensions } from '../utils/format';
import FileActions from './FileActions';
import FileTypeIcon from './FileTypeIcon';

// driveLabel is shown with the path when results come from more than one drive.
export default function FileItem({ item, itemPath, drive, driveLabel, isSearch, focused, index, visibleItems, onNavigateFolder, onPreview, onDelete, onRename, onInfo, onExtract, onCompress, onCopy, onCopyTo, onMoveTo, onMoveItems, onDownload, onShare, onRequestFiles, readOnly }) {
  const { state, dispatch } = useAppContext();
  const { isPinned, togglePin } = useQuickAccess();
  const [actionsOpen, setActionsOpen] = useState(false);

  const extension = getFileExtension(item.name);
  const rowKey = selectionKey(drive, itemPath, item.name);
  const isSelected = state.selectedItems.has(rowKey);
  const apiImagePath = childPath(itemPath, item.name);

  // Files arrive with their size; folders (and size-less search hits) are fetched lazily below.
  // The fetched value is tagged with its item so a reused row never shows another item's size.
  const knownSize = item.size != null ? formatBytes(item.size) : null;
  const itemKey = `${drive}:${itemPath}:${item.name}`;
  const [fetchedSize, setFetchedSize] = useState({ key: null, text: null });
  const sizeText = knownSize ?? (fetchedSize.key === itemKey ? fetchedSize.text : null);

  useEffect(() => {
    if (item.size != null) return;
    let cancelled = false;
    const { promise, cancel } = scheduleBackgroundTask(
      (signal) => apiGetSize(item.name, itemPath, drive, signal)
    );
    promise.then(
      (data) => {
        if (cancelled) return;
        setFetchedSize({ key: itemKey, text: formatBytes(data.size) });
        if (!isSearch) dispatch({ type: 'UPDATE_FILE_SIZE', payload: { name: item.name, size: data.size } });
      },
      (err) => {
        // Aborted by navigation/unmount: not a real failure.
        if (cancelled || err?.name === 'AbortError') return;
        setFetchedSize({ key: itemKey, text: '---' });
      }
    );
    return () => { cancelled = true; cancel(); };
  }, [item.name, item.size, itemPath, drive, itemKey, isSearch, dispatch]);

  // Thumbnails go through the background queue, never a bare <img src>, so a navigation can
  // abort them instead of leaving the next listing stuck behind them.
  const isImageThumb = item.type !== 'folder' && imageExtensions.includes(extension);
  const [thumb, setThumb] = useState({ key: null, url: null });
  const thumbUrl = thumb.key === itemKey ? thumb.url : null;
  useEffect(() => {
    if (!isImageThumb) return;
    let objectUrl = null;
    let cancelled = false;
    const { promise, cancel } = scheduleBackgroundTask(async (signal) => {
      // Plain fetch: a thumbnail's stray 403 must not bounce the app to the login page.
      const res = await fetch(
        `/api/thumbnail?path=${encodeURIComponent(apiImagePath)}&drive=${encodeURIComponent(drive)}`,
        { signal }
      );
      if (!res.ok) throw new Error('thumbnail unavailable');
      return res.blob();
    });
    promise.then(
      (blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setThumb({ key: itemKey, url: objectUrl });
      },
      () => { /* aborted or failed: keep the type icon */ }
    );
    return () => {
      cancelled = true;
      cancel();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [isImageThumb, apiImagePath, drive, itemKey]);

  let iconHtml;
  if (item.type === 'folder') {
    iconHtml = <FileTypeIcon type="folder" />;
  } else if (isImageThumb) {
    iconHtml = thumbUrl ? <img src={thumbUrl} alt={item.name} draggable={false} /> : <FileTypeIcon type="image" />;
  } else if (audioExtensions.includes(extension)) {
    iconHtml = <FileTypeIcon type="audio" />;
  } else if (rawImageExtensions.includes(extension)) {
    iconHtml = <FileTypeIcon type="image" />;
  } else if (pdfExtensions.includes(extension)) {
    iconHtml = <FileTypeIcon type="pdf" />;
  } else if (videoExtensions.includes(extension) || movExtensions.includes(extension)) {
    iconHtml = <FileTypeIcon type="video" />;
  } else if (archiveExtensions.includes(extension)) {
    iconHtml = <FileTypeIcon type="archive" />;
  } else {
    iconHtml = <FileTypeIcon type="file" />;
  }

  const handleSelectionClick = useCallback((e) => {
    e.preventDefault(); // Prevent native checkbox toggle; we manage state ourselves

    const newSelected = new Map(state.selectedItems);
    const isChecking = !isSelected;

    if (e.shiftKey && state.lastClickedIndex !== -1 && index !== undefined && visibleItems) {
      const start = Math.min(state.lastClickedIndex, index);
      const end = Math.max(state.lastClickedIndex, index);
      for (let i = start; i <= end; i++) {
        const rangeItem = visibleItems[i];
        if (rangeItem) {
          const rangePath = isSearch ? rangeItem.path : itemPath;
          const rangeDrive = isSearch ? rangeItem.drive : drive;
          const key = selectionKey(rangeDrive, rangePath, rangeItem.name);
          if (isChecking) {
            newSelected.set(key, { name: rangeItem.name, path: rangePath, drive: rangeDrive, type: rangeItem.type });
          } else {
            newSelected.delete(key);
          }
        }
      }
    } else {
      if (isChecking) {
        newSelected.set(rowKey, { name: item.name, path: itemPath, drive, type: item.type });
      } else {
        newSelected.delete(rowKey);
      }
    }

    dispatch({ type: 'SET_SELECTED_ITEMS', payload: newSelected });
    if (index !== undefined) dispatch({ type: 'SET_LAST_CLICKED_INDEX', payload: index });
  }, [state.selectedItems, state.lastClickedIndex, isSelected, rowKey, item.name, item.type, itemPath, drive, index, visibleItems, isSearch, dispatch]);

  const isGrid = state.viewMode === 'grid';

  const open = useCallback(() => {
    if (item.type === 'folder') onNavigateFolder(item.name, itemPath, drive);
    else onPreview(item.name, itemPath, drive);
  }, [item.type, item.name, itemPath, drive, onNavigateFolder, onPreview]);

  // Grid view has no checkboxes: click selects, double click opens. The single click is
  // deferred so a double click can cancel it.
  const clickTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(clickTimerRef.current), []);

  const handleCardClick = useCallback((e) => {
    if (!isGrid) { open(); return; }            // list view: click opens (selection is via the checkbox)
    if (e.shiftKey) { handleSelectionClick(e); return; }
    if (clickTimerRef.current) return;
    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null;
      handleSelectionClick(e);
    }, 220);
  }, [isGrid, open, handleSelectionClick]);

  const handleCardDoubleClick = useCallback(() => {
    if (!isGrid) return;
    if (clickTimerRef.current) { clearTimeout(clickTimerRef.current); clickTimerRef.current = null; }
    open();
  }, [isGrid, open]);

  const { isDropTarget, dropHandlers } = useMoveTarget(drive, apiImagePath, onMoveItems);

  const handleDragStart = useCallback((e) => {
    const items = isSelected
      ? state.selectedItems
      : new Map([[rowKey, { name: item.name, path: itemPath, drive, type: item.type }]]);
    startItemDrag(e, Array.from(items.values()));
    dispatch({ type: 'SET_DRAG_ITEMS', payload: items });
  }, [isSelected, state.selectedItems, rowKey, item.name, item.type, itemPath, drive, dispatch]);

  const rowClass = [
    'file-item',
    isSelected && 'selected',
    focused && 'focused',
    isGrid && 'view-grid',
    state.dragItems?.has(rowKey) && 'dragging',
    isDropTarget && 'drop-target',
  ].filter(Boolean).join(' ');

  const handleInfoClick = useCallback(() => onInfo(item.name, itemPath, drive), [item.name, itemPath, drive, onInfo]);
  const handleDeleteClick = useCallback(() => onDelete(item.name, itemPath, drive), [item.name, itemPath, drive, onDelete]);
  const handleRenameClick = useCallback(() => onRename(item.name, itemPath, drive), [item.name, itemPath, drive, onRename]);

  return (
    <li
      className={rowClass}
      data-name={item.name}
      data-type={item.type}
      data-path={itemPath}
      data-drive={drive}
      draggable={!readOnly}
      onDragStart={handleDragStart}
      {...(item.type === 'folder' && !readOnly && dropHandlers)}
    >
      <div className="selection-box">
        <label className="custom-checkbox-label" onClick={handleSelectionClick}>
          <input
            type="checkbox"
            className="file-checkbox"
            data-name={item.name}
            checked={isSelected}
            readOnly
          />
          <span className="custom-checkbox-box"></span>
        </label>
      </div>
      <div
        className="file-info"
        onClick={handleCardClick}
        onDoubleClick={handleCardDoubleClick}
      >
        <div className="file-icon">{iconHtml}</div>
        <div className="file-details">
          <span className="file-name">{item.name}</span>
          {isSearch && <span className="search-result-path">in: {driveLabel && `${driveLabel} · `}{item.path}</span>}
          {item.snippet && <span className="search-result-snippet">{item.page ? `p. ${item.page}: ` : ''}…{item.snippet}…</span>}
        </div>
      </div>
      <div className="file-meta">
        <span className="file-modified">{formatDate(item.mtime)}</span>
        <span className="file-size">
          {sizeText === null ? <div className="loader"></div> : sizeText}
        </span>
      </div>
      <FileActions
        name={item.name}
        type={item.type}
        path={itemPath}
        drive={drive}
        extension={extension}
        isGrid={isGrid}
        open={actionsOpen}
        onToggle={() => setActionsOpen(!actionsOpen)}
        onClose={() => setActionsOpen(false)}
        onShare={() => onShare(item.name, item.type, itemPath, drive)}
        onRequestFiles={item.type === 'folder' && !readOnly ? () => onRequestFiles(item.name, itemPath, drive) : undefined}
        onDownload={() => onDownload(item.name, item.type, itemPath, drive)}
        onInfo={handleInfoClick}
        pinned={isPinned(drive, apiImagePath)}
        onTogglePin={item.type === 'folder' ? () => togglePin(drive, apiImagePath) : undefined}
        onExtract={() => onExtract(item.name, itemPath, drive)}
        onCompress={() => onCompress(item.name, item.type, itemPath, drive)}
        onCopy={() => onCopy(item.name, itemPath, drive)}
        onCopyTo={() => onCopyTo(item.name, item.type, itemPath, drive)}
        onMoveTo={() => onMoveTo(item.name, item.type, itemPath, drive)}
        onRename={handleRenameClick}
        onDelete={handleDeleteClick}
      />
    </li>
  );
}
