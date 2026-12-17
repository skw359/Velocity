import { useState, useEffect, useRef, useCallback } from 'react';
import { apiListTrash, apiRestoreTrashItem, apiDeleteTrashItem, apiEmptyTrash } from '../api/fetch';
import { formatBytes, formatDate } from '../utils/format';
import ConfirmModal from '../components/modals/ConfirmModal';
import { useConfirm } from '../hooks/useConfirm';

const TRASH_ICON = 'M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16';

function location(item, folder = item.originalPath) {
  return `${item.driveName || item.drive}${folder === '/' ? '' : folder}`;
}

export default function TrashPage({ active, onChanged }) {
  const headingRef = useRef(null);
  const [items, setItems] = useState(null); // null until the first load
  const [retentionDays, setRetentionDays] = useState(null);
  const [busy, setBusy] = useState(null); // an item id, or 'all'
  const [msg, setMsg] = useState(null); // { ok, text }
  const [ask, confirmProps] = useConfirm(active);

  const load = useCallback(async () => {
    try {
      const data = await apiListTrash();
      setItems(data.items || []);
      setRetentionDays(data.retentionDays);
    } catch (e) {
      setItems([]);
      setMsg({ ok: false, text: e.message });
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    headingRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
    setMsg(null);
    load();
  }, [active, load]);

  const run = async (key, action) => {
    setBusy(key);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await action() });
      onChanged?.();
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(null);
      load();
    }
  };

  const handleRestore = (item) => run(item.id, async () => {
    const { name, path } = await apiRestoreTrashItem(item.id);
    const where = location(item, path);
    return name === item.name
      ? `Restored '${name}' to ${where}.`
      : `Restored '${item.name}' to ${where} as '${name}', because '${item.name}' is taken there.`;
  });

  const handleDelete = (item) => ask({
    title: 'Delete forever',
    message: <>Delete <span className="modal-filename">{item.name}</span> for good? This cannot be undone.</>,
    confirmLabel: 'Delete forever',
    onConfirm: () => run(item.id, async () => {
      await apiDeleteTrashItem(item.id);
      return `Deleted '${item.name}' for good.`;
    }),
  });

  const handleEmpty = () => ask({
    title: 'Empty trash',
    message: `Delete all ${items.length} item${items.length === 1 ? '' : 's'} in the trash for good? This cannot be undone.`,
    confirmLabel: 'Empty trash',
    onConfirm: () => run('all', async () => {
      const { removed } = await apiEmptyTrash();
      return `Deleted ${removed} item${removed === 1 ? '' : 's'} for good.`;
    }),
  });

  const totalSize = (items || []).reduce((sum, it) => sum + (it.size || 0), 0);
  const subtitle = retentionDays == null
    ? ' '
    : retentionDays > 0
      ? `Deleted and replaced items stay here for ${retentionDays} days, then are deleted for good.`
      : 'Deleted and replaced items stay here until you empty the trash.';

  return (
    <div className="settings-page">
      <div className="settings-header">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="settings-header-icon" aria-hidden="true">
          <path d={TRASH_ICON} />
        </svg>
        <div>
          <h1 ref={headingRef} tabIndex={-1} className="settings-title">Trash</h1>
          <p className="settings-subtitle">{subtitle}</p>
        </div>
      </div>

      <section className="settings-section" aria-label="Items in the trash">
        {msg && (
          <p className={`settings-message settings-message-${msg.ok ? 'success' : 'error'}`} role="status">{msg.text}</p>
        )}

        {items === null && <p className="settings-note">Loading…</p>}
        {items && items.length === 0 && <p className="settings-note">The trash is empty.</p>}

        {items && items.length > 0 && (
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">{items.length} item{items.length === 1 ? '' : 's'}</span>
              <span className="settings-description">
                {formatBytes(totalSize)} in total. Items in the trash still take up space on their drive.
              </span>
            </div>
            <button className="modal-button modal-button-delete" disabled={busy !== null} onClick={handleEmpty}>
              {busy === 'all' ? 'Emptying…' : 'Empty trash'}
            </button>
          </div>
        )}

        {items && items.map((item) => (
          <div key={item.id} className="settings-row">
            <div className="settings-row-info">
              <span className="settings-account-name">
                {item.name}
                {item.itemType === 'folder' && <span className="settings-account-tag">folder</span>}
                {item.reason === 'replaced' && <span className="settings-account-tag">replaced</span>}
                {!item.available && <span className="settings-account-tag settings-account-tag-off">drive not connected</span>}
              </span>
              <span className="settings-description">
                From {location(item)}
                {' · '}{item.reason === 'replaced' ? 'Replaced' : 'Deleted'} {formatDate(item.deletedAt)}
                {item.size != null && ` · ${formatBytes(item.size)}`}
                {item.expiresAt && ` · Deleted for good on ${formatDate(item.expiresAt)}`}
              </span>
            </div>
            <div className="settings-actions">
              <button className="modal-button modal-button-cancel" disabled={busy !== null || !item.available} onClick={() => handleRestore(item)}>
                {busy === item.id ? 'Working…' : 'Restore'}
              </button>
              <button className="modal-button modal-button-delete" disabled={busy !== null || !item.available} onClick={() => handleDelete(item)}>
                Delete forever
              </button>
            </div>
          </div>
        ))}
      </section>

      <ConfirmModal {...confirmProps} />
    </div>
  );
}
