import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

const EDGE_GAP = 8;

const ICONS = {
  download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><line x1="12" y1="15" x2="12" y2="3" /></>,
  rename: <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />,
  delete: <path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />,
  selectAll: <><rect x="3" y="3" width="18" height="18" rx="2" /><polyline points="8 12 11 15 16 9" /></>,
};

// entries: [{ icon, label, onSelect, danger }]
export default function FileContextMenu({ x, y, entries, onClose }) {
  const menuRef = useRef(null);

  // Opens toward the pointer's other side when it would run off the window.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const { offsetWidth: width, offsetHeight: height } = menu;
    const left = x + width + EDGE_GAP > window.innerWidth ? x - width : x;
    const top = y + height + EDGE_GAP > window.innerHeight ? y - height : y;
    menu.style.left = `${Math.max(EDGE_GAP, left)}px`;
    menu.style.top = `${Math.max(EDGE_GAP, top)}px`;
  }, [x, y]);

  useEffect(() => {
    const closeIfOutside = (e) => { if (!menuRef.current?.contains(e.target)) onClose(); };
    const closeOnEscape = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', closeIfOutside, true);
    document.addEventListener('contextmenu', closeIfOutside, true);
    document.addEventListener('keydown', closeOnEscape);
    // Page scrolls only: capturing would also catch a text field resetting its own scroll on blur.
    window.addEventListener('scroll', onClose);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    window.addEventListener('popstate', onClose);
    return () => {
      document.removeEventListener('mousedown', closeIfOutside, true);
      document.removeEventListener('contextmenu', closeIfOutside, true);
      document.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('scroll', onClose);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('popstate', onClose);
    };
  }, [onClose]);

  // Portaled to <body>: a fading ancestor would otherwise offset the fixed position.
  return createPortal(
    <div
      ref={menuRef}
      className="actions-menu context-menu show"
      role="menu"
      style={{ left: x, top: y }}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
    >
      {entries.map(({ icon, label, onSelect, danger }) => (
        <div
          key={icon}
          role="menuitem"
          className={`add-menu-item actions-menu-item${danger ? ' actions-menu-item-danger' : ''}`}
          onClick={() => { onClose(); onSelect(); }}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            {ICONS[icon]}
          </svg>
          {label}
        </div>
      ))}
    </div>,
    document.body,
  );
}
