import { samePath } from './conflicts';

// Until the drop, a page can read only a drag's types, not its data.
const ITEM_DRAG_TYPE = 'application/x-velocity-items';

export const isItemDrag = (e) => e.dataTransfer.types.includes(ITEM_DRAG_TYPE);
export const isFileDrag = (e) => e.dataTransfer.types.includes('Files');

export const childPath = (path, name) => `${path.replace(/\/+$/, '')}/${name}`;

export function canMoveInto(items, destPath, destDrive) {
  let moves = false;
  for (const { name, path, drive, type } of items) {
    if (drive !== destDrive) { moves = true; continue; }
    if (type === 'folder' && `${destPath}/`.startsWith(`${childPath(path, name)}/`)) return false;
    if (!samePath(path, destPath)) moves = true;
  }
  return moves;
}

const FILE_ICON = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>';
const FOLDER_ICON = '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>';

export function startItemDrag(e, items) {
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData(ITEM_DRAG_TYPE, String(items.length));

  const preview = document.createElement('div');
  preview.className = `drag-preview${items.length > 1 ? ' multiple' : ''}`;
  preview.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${items.every(it => it.type === 'folder') ? FOLDER_ICON : FILE_ICON}</svg><span></span>`;
  preview.lastChild.textContent = items.length === 1 ? items[0].name : `${items.length} items`;
  document.body.appendChild(preview);
  e.dataTransfer.setDragImage(preview, -12, -8);
  // The browser takes its picture once this handler returns.
  setTimeout(() => preview.remove(), 0);
}
