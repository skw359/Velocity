import { useEffect, useRef, useState } from 'react';
import { useAppContext } from '../context/AppContext';
import { useQuickAccess } from '../context/QuickAccessContext';
import { formatDate, getFileCategory } from '../utils/format';
import FileTypeIcon from './FileTypeIcon';
import { STAR_ICON } from './icons';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function openedAgo(iso) {
  const elapsed = Date.now() - new Date(iso).getTime();
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < 24 * HOUR) return `${Math.floor(elapsed / HOUR)} h ago`;
  return formatDate(iso);
}

function parentOf(path) {
  const cut = path.lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
}

function RemoveButton({ label, onClick }) {
  return (
    <button type="button" className="quick-access-remove" title={label} aria-label={label} onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
      </svg>
    </button>
  );
}

export default function QuickAccessMenu({ onOpenFolder, onOpenFile }) {
  const { state } = useAppContext();
  const { pinned, recent, refresh, unpin, forgetRecent, clearRecent } = useQuickAccess();
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);
  const buttonRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    refresh();
    const closeIfOutside = (e) => { if (!containerRef.current?.contains(e.target)) setOpen(false); };
    const closeOnEscape = (e) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('mousedown', closeIfOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeIfOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open, refresh]);

  // Same names as the breadcrumb's first crumb.
  const rootName = (drive) => {
    if (drive === 'internal') return 'content';
    return state.availableDrives.find(d => d.id === drive)?.label || drive;
  };
  const where = (drive, dir) => `${rootName(drive)}${dir === '/' ? '' : dir}`;

  const choose = (action) => {
    setOpen(false);
    action();
  };

  return (
    <div className="quick-access" ref={containerRef}>
      <button
        ref={buttonRef}
        type="button"
        className={`icon-btn${open ? ' active' : ''}`}
        title="Quick access"
        aria-label="Quick access"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{STAR_ICON}</svg>
      </button>
      {open && (
        <div className="quick-access-panel" role="dialog" aria-label="Quick access">
          <section>
            <div className="quick-access-heading">
              <span>Pinned folders</span>
            </div>
            {pinned.length === 0 ? (
              <p className="quick-access-empty">Pin a folder from its menu, or with the pin next to the path, to keep it here.</p>
            ) : (
              <ul className="quick-access-list">
                {pinned.map(p => (
                  <li key={`${p.drive}:${p.path}`} className={`quick-access-row${p.missing ? ' missing' : ''}`}>
                    <button
                      type="button"
                      className="quick-access-item"
                      disabled={p.missing}
                      title={p.missing ? 'This folder no longer exists or its drive is not available' : where(p.drive, p.path)}
                      onClick={() => choose(() => onOpenFolder(p.drive, p.path))}
                    >
                      <span className="quick-access-icon"><FileTypeIcon type="folder" /></span>
                      <span className="quick-access-text">
                        <span className="quick-access-name">{p.name || rootName(p.drive)}</span>
                        <span className="quick-access-sub">
                          {p.missing ? 'Not found' : p.path === '/' ? 'Drive root' : where(p.drive, parentOf(p.path))}
                        </span>
                      </span>
                    </button>
                    <RemoveButton label={`Unpin ${p.name || rootName(p.drive)}`} onClick={() => unpin(p.drive, p.path)} />
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <div className="quick-access-heading">
              <span>Recent files</span>
              {recent.length > 0 && (
                <button type="button" className="quick-access-clear" onClick={clearRecent}>Clear</button>
              )}
            </div>
            {recent.length === 0 ? (
              <p className="quick-access-empty">Files you open show up here.</p>
            ) : (
              <ul className="quick-access-list">
                {recent.map(r => (
                  <li key={`${r.drive}:${r.dir}/${r.name}`} className="quick-access-row">
                    <button
                      type="button"
                      className="quick-access-item"
                      title={`${where(r.drive, r.dir === '/' ? `/${r.name}` : `${r.dir}/${r.name}`)}`}
                      onClick={() => choose(() => onOpenFile(r.drive, r.dir, r.name))}
                    >
                      <span className="quick-access-icon"><FileTypeIcon type={getFileCategory({ type: 'file', name: r.name })} /></span>
                      <span className="quick-access-text">
                        <span className="quick-access-name">{r.name}</span>
                        <span className="quick-access-sub">{where(r.drive, r.dir)} · {openedAgo(r.openedAt)}</span>
                      </span>
                    </button>
                    <RemoveButton label={`Remove ${r.name} from recent files`} onClick={() => forgetRecent(r.drive, r.dir, r.name)} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
