import { useEffect } from 'react';
import { useAppContext } from '../context/AppContext';
import { selectionKey } from '../utils/selection';

const TEXT_FIELD = 'input:not([type="checkbox"]), textarea, select, [contenteditable="true"]';
// Enter and Space already activate these, so the list leaves those keys to them.
const ACTIVATES = 'button, a[href], [role="menuitem"]';

// The grid's column count, read from the layout: the cards on the first card's row.
function columnCount(area) {
  const cards = area.querySelectorAll('#file-list > .file-item');
  let n = 0;
  while (n < cards.length && cards[n].offsetTop === cards[0].offsetTop) n++;
  return Math.max(n, 1);
}

// Keyboard control of the file list. `focusKey` is the keyboard cursor, separate from the
// checkbox selection: commands act on the selection, or on the cursor's item when none is selected.
export function useFileShortcuts({
  areaRef, items, entryOf, focusKey, moveFocus, menuOpen, isReadOnly,
  selectItems, onReveal, onOpen, onRename, onDelete, onMassDelete, onPaste, onFocusSearch,
}) {
  const { state, dispatch } = useAppContext();

  useEffect(() => {
    const handler = (e) => {
      const area = areaRef.current;
      if (!area?.offsetParent || e.defaultPrevented || e.altKey) return; // another page is showing
      if (menuOpen || document.querySelector('.modal-overlay.show')) return;
      if (e.target.closest?.(TEXT_FIELD)) return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const keyOf = (item) => {
        const { drive, path, name } = entryOf(item);
        return selectionKey(drive, path, name);
      };
      const index = focusKey ? items.findIndex(item => keyOf(item) === focusKey) : -1;
      const focused = index >= 0 ? entryOf(items[index]) : null;
      const selected = Array.from(state.selectedItems.values());
      const targets = selected.length > 0 ? selected : focused ? [focused] : [];
      // A selection that is only partly read-only goes ahead: the server refuses it and says why.
      const readOnly = targets.length > 0 && targets.every(({ drive }) => isReadOnly(drive));

      const grid = state.viewMode === 'grid';
      const vertical = key === 'ArrowUp' || key === 'ArrowDown';
      if (!mod && (vertical || (grid && (key === 'ArrowLeft' || key === 'ArrowRight')))) {
        if (items.length === 0) return;
        e.preventDefault();
        const step = (key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 1) * (vertical && grid ? columnCount(area) : 1);
        const from = index >= 0 ? index : state.lastClickedIndex;
        const next = from >= 0 && from < items.length
          ? Math.min(Math.max(from + step, 0), items.length - 1)
          : 0;
        moveFocus(keyOf(items[next]));
        onReveal(next);
        if (e.shiftKey) {
          const anchor = state.lastClickedIndex >= 0 && state.lastClickedIndex < items.length
            ? state.lastClickedIndex
            : Math.max(from, 0);
          const range = items.slice(Math.min(anchor, next), Math.max(anchor, next) + 1);
          dispatch({ type: 'SET_SELECTED_ITEMS', payload: new Map(range.map(item => [keyOf(item), entryOf(item)])) });
          dispatch({ type: 'SET_LAST_CLICKED_INDEX', payload: anchor });
        } else {
          // A later Shift+click or Shift+arrow then extends from the cursor.
          dispatch({ type: 'SET_LAST_CLICKED_INDEX', payload: next });
        }
        return;
      }

      if (!mod && (key === 'Enter' || key === ' ') && e.target.closest?.(ACTIVATES)) return;

      if (!mod && key === ' ') {
        if (!focused) return;
        e.preventDefault();
        const next = new Map(state.selectedItems);
        if (next.has(focusKey)) next.delete(focusKey);
        else next.set(focusKey, focused);
        dispatch({ type: 'SET_SELECTED_ITEMS', payload: next });
        dispatch({ type: 'SET_LAST_CLICKED_INDEX', payload: index });
        return;
      }

      if (!mod && key === 'Enter') {
        const item = focused ?? (selected.length === 1 ? selected[0] : null);
        if (!item) return;
        e.preventDefault();
        onOpen(item);
        return;
      }

      if (!mod && key === 'F2') {
        if (readOnly || targets.length !== 1) return;
        e.preventDefault();
        const { name, path, drive } = targets[0];
        onRename(name, path, drive);
        return;
      }

      // macOS keyboards label Backspace "delete"; Finder moves to the trash with Cmd+Delete.
      if ((!mod && key === 'Delete') || (e.metaKey && key === 'Backspace')) {
        if (readOnly || targets.length === 0) return;
        e.preventDefault();
        if (selected.length > 1) onMassDelete();
        else onDelete(targets[0].name, targets[0].path, targets[0].drive);
        return;
      }

      if (!mod && key === '/') {
        e.preventDefault();
        onFocusSearch();
        return;
      }

      if (!mod && key === 'Escape' && state.transferOp && state.selectedItems.size === 0) {
        dispatch({ type: 'CANCEL_TRANSFER' });
        return;
      }

      if (!mod || e.shiftKey) return;

      if (key === 'a') {
        if (items.length === 0) return;
        e.preventDefault();
        selectItems(items);
        return;
      }

      if (key === 'c' || key === 'x') {
        if (window.getSelection()?.toString()) return; // copying highlighted text
        if (targets.length === 0 || (key === 'x' && readOnly)) return;
        e.preventDefault();
        // The copy/move bar stands in for a clipboard, so it stays up while browsing to the destination.
        dispatch({
          type: 'START_TRANSFER',
          payload: {
            mode: key === 'c' ? 'copy' : 'move',
            items: targets.map(({ name, path, drive }) => ({ name, sourcePath: path, sourceDrive: drive })),
          },
        });
        return;
      }

      // Without copied items the paste goes on to the image upload in usePasteUpload.
      if (key === 'v' && state.transferOp && !isReadOnly(state.currentDrive)) {
        e.preventDefault();
        onPaste();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  });
}
