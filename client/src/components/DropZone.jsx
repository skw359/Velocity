import { useState, useEffect, useRef } from 'react';
import { isFileDrag, isItemDrag } from '../utils/itemDrag';

export default function DropZone({ onDrop }) {
  const [active, setActive] = useState(false);
  const dragCounterRef = useRef(0);

  useEffect(() => {
    const handleDragEnter = (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragCounterRef.current++;
      setActive(true);
    };
    const handleDragLeave = (e) => {
      if (!isFileDrag(e)) return;
      dragCounterRef.current--;
      if (dragCounterRef.current === 0) setActive(false);
    };
    const handleDragOver = (e) => {
      if (isItemDrag(e)) return;
      e.preventDefault();
      // A dropped link would otherwise replace the app with the page it points to.
      if (!isFileDrag(e)) e.dataTransfer.dropEffect = 'none';
    };
    const handleDrop = (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragCounterRef.current = 0;
      setActive(false);
      onDrop(e.dataTransfer.items);
    };

    document.addEventListener('dragenter', handleDragEnter);
    document.addEventListener('dragleave', handleDragLeave);
    document.addEventListener('dragover', handleDragOver);
    document.addEventListener('drop', handleDrop);
    return () => {
      document.removeEventListener('dragenter', handleDragEnter);
      document.removeEventListener('dragleave', handleDragLeave);
      document.removeEventListener('dragover', handleDragOver);
      document.removeEventListener('drop', handleDrop);
    };
  }, [onDrop]);

  return (
    <div className={`drop-zone${active ? ' active' : ''}`}>
      <div className="drop-zone-text">Drop files or folders here</div>
    </div>
  );
}
