import { useState, useRef, useLayoutEffect, useMemo } from 'react';
import { squarify } from '../utils/treemap';
import { formatBytes, formatShare } from '../utils/format';

const MAX_TILES = 40;
// A tile smaller than this can't be read or clicked, so the rest are drawn as one.
const MIN_SHARE = 0.002;
const GAP = 2;
const TIP_WIDTH = 250;

function tileItems(items, total) {
  const shown = items.filter((it, i) => i < MAX_TILES && it.size / total >= MIN_SHARE);
  const rest = items.slice(shown.length).filter((it) => it.size > 0);
  if (rest.length < 2) return [...shown, ...rest];
  const combined = {
    name: `${rest.length} smaller items`,
    type: 'rest',
    size: rest.reduce((sum, it) => sum + it.size, 0),
  };
  return [...shown, combined].sort((a, b) => b.size - a.size);
}

// items: [{ name, type: 'folder' | 'file' | 'hidden', size }], largest first.
export default function Treemap({ items, total, onSelect }) {
  const boxRef = useRef(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [tip, setTip] = useState(null); // { item, x, y }

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setBox({ width, height });
    });
    observer.observe(boxRef.current);
    return () => observer.disconnect();
  }, []);

  const tiles = useMemo(
    () => squarify(tileItems(items, total), box.width, box.height),
    [items, total, box],
  );

  const showTip = (item, x, y) => setTip({ item, x: Math.min(x, Math.max(0, box.width - TIP_WIDTH)), y });

  return (
    <div className="treemap" ref={boxRef} onPointerLeave={() => setTip(null)}>
      {tiles.map(({ item, x, y, width, height }) => {
        const selectable = item.type === 'folder' || item.type === 'file';
        return (
          <button
            key={`${item.type}:${item.name}`}
            type="button"
            className={`treemap-tile treemap-${item.type}`}
            style={{ left: x, top: y, width: Math.max(1, width - GAP), height: Math.max(1, height - GAP) }}
            aria-label={`${item.name}, ${item.type === 'folder' ? 'folder, ' : ''}${formatBytes(item.size)}, ${formatShare(item.size, total)}`}
            aria-disabled={!selectable}
            onClick={() => { if (selectable) { setTip(null); onSelect(item); } }}
            onPointerMove={(e) => {
              const rect = boxRef.current.getBoundingClientRect();
              showTip(item, e.clientX - rect.left + 14, e.clientY - rect.top + 14);
            }}
            onFocus={(e) => { if (e.target.matches(':focus-visible')) showTip(item, x + 10, y + Math.min(height, 40)); }}
            onBlur={() => setTip(null)}
          >
            {width >= 76 && height >= 48 && (
              <>
                <span className="treemap-name">{item.name}</span>
                <span className="treemap-size">{formatBytes(item.size)}</span>
              </>
            )}
          </button>
        );
      })}
      {tip && (
        <div className="treemap-tip" style={{ left: tip.x, top: tip.y }} aria-hidden="true">
          <strong>{formatBytes(tip.item.size)} · {formatShare(tip.item.size, total)}</strong>
          <span>{tip.item.name}</span>
        </div>
      )}
    </div>
  );
}
