import { useState } from 'react';
import { useAppContext } from '../context/AppContext';
import { canMoveInto, isItemDrag } from '../utils/itemDrag';

export function useMoveTarget(destDrive, destPath, onMoveItems) {
  const { state, dispatch } = useAppContext();
  const [hovered, setHovered] = useState(false);
  const { dragItems } = state;

  const accepts = (e) => !!dragItems && isItemDrag(e) && canMoveInto(dragItems.values(), destPath, destDrive);

  const hover = (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setHovered(true);
  };

  return {
    isDropTarget: hovered && !!dragItems,
    dropHandlers: {
      // Both: entering a child element sends no dragover, and a drop right then would be refused.
      onDragEnter: hover,
      onDragOver: hover,
      onDragLeave: (e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setHovered(false);
      },
      onDrop: (e) => {
        setHovered(false);
        if (!accepts(e)) return;
        e.preventDefault();
        dispatch({ type: 'SET_DRAG_ITEMS', payload: null });
        onMoveItems([...dragItems.values()], destPath, destDrive);
      },
    },
  };
}
