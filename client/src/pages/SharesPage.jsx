import { useState, useEffect, useRef, useCallback } from 'react';
import { apiListShares, apiRevokeShare } from '../api/fetch';
import { formatDate } from '../utils/format';
import { copyText } from '../utils/clipboard';
import ShareModal from '../components/modals/ShareModal';

const LINK_ICON = 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71';

function location(share) {
  if (share.itemNames) {
    const shown = share.itemNames.slice(0, 3).join(', ');
    const more = share.itemNames.length - 3;
    return `${shown}${more > 0 ? ` and ${more} more` : ''} on ${share.driveName}`;
  }
  return `${share.driveName}${share.path === '/' ? '' : share.path}`;
}

function unavailableLabel(share) {
  return share.unavailableReason === 'no_access' ? 'no drive access' : 'item missing';
}

export default function SharesPage({ active }) {
  const headingRef = useRef(null);
  const copyTimer = useRef(null);
  const [shares, setShares] = useState(null);
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  const [copied, setCopied] = useState(null);
  const [managing, setManaging] = useState({ show: false, share: null });

  const load = useCallback(async () => {
    try {
      setShares((await apiListShares()).shares || []);
    } catch (e) {
      setShares([]);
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

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const handleCopy = async (share) => {
    if (await copyText(`${window.location.origin}${share.url}`)) {
      setCopied(share.token);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(null), 2000);
    } else {
      setMsg({ ok: false, text: 'Could not copy automatically. Open the link with Manage and copy it from there.' });
    }
  };

  const handleRemove = async (share) => {
    if (!window.confirm(`Remove the link to '${share.name}'? Anyone who has it will no longer be able to open it.`)) return;
    setBusy(share.token);
    setMsg(null);
    try {
      await apiRevokeShare(share.token);
      setMsg({ ok: true, text: `Removed the link to '${share.name}'.` });
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(null);
      load();
    }
  };

  const expired = (shares || []).filter((s) => s.expired);

  const handleRemoveExpired = async () => {
    if (!window.confirm(`Remove ${expired.length} expired link${expired.length === 1 ? '' : 's'}?`)) return;
    setBusy('expired');
    setMsg(null);
    const results = await Promise.allSettled(expired.map((s) => apiRevokeShare(s.token)));
    const failed = results.filter((r) => r.status === 'rejected').length;
    setMsg(failed
      ? { ok: false, text: `Could not remove ${failed} of the expired links. Try again.` }
      : { ok: true, text: `Removed ${expired.length} expired link${expired.length === 1 ? '' : 's'}.` });
    setBusy(null);
    load();
  };

  return (
    <div className="settings-page">
      <div className="settings-header">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="settings-header-icon" aria-hidden="true">
          <path d={LINK_ICON} />
        </svg>
        <div>
          <h1 ref={headingRef} tabIndex={-1} className="settings-title">Shared links</h1>
          <p className="settings-subtitle">Every link you have made to your files and folders. Removing a link stops it working for everyone who has it.</p>
        </div>
      </div>

      <section className="settings-section" aria-label="Your share links">
        {msg && (
          <p className={`settings-message settings-message-${msg.ok ? 'success' : 'error'}`} role="status">{msg.text}</p>
        )}

        {shares === null && <p className="settings-note">Loading…</p>}
        {shares && shares.length === 0 && (
          <p className="settings-note">You haven't shared anything yet. To share a file or folder, open its menu and choose Share.</p>
        )}

        {expired.length > 0 && (
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-label">{expired.length} expired link{expired.length === 1 ? '' : 's'}</span>
              <span className="settings-description">Expired links no longer open. Set a new expiry date with Manage, or remove them.</span>
            </div>
            <button className="modal-button modal-button-cancel" disabled={busy !== null} onClick={handleRemoveExpired}>
              {busy === 'expired' ? 'Removing…' : 'Remove expired'}
            </button>
          </div>
        )}

        {shares && shares.map((share) => (
          <div key={share.token} className="settings-row">
            <div className="settings-row-info">
              <span className="settings-account-name">
                {share.name}
                {share.type === 'folder' && <span className="settings-account-tag">folder</span>}
                <span className="settings-account-tag">{share.access === 'public' ? 'anyone with the link' : 'only you'}</span>
                {share.hasPassword && <span className="settings-account-tag">password</span>}
                {share.expired && <span className="settings-account-tag settings-account-tag-off">expired</span>}
                {!share.available && <span className="settings-account-tag settings-account-tag-off">{unavailableLabel(share)}</span>}
              </span>
              <span className="settings-description">
                {location(share)}
                {' · '}Created {formatDate(share.createdAt)}
                {share.expiresAt && ` · ${share.expired ? 'Expired' : 'Expires'} ${formatDate(share.expiresAt)}`}
              </span>
            </div>
            <div className="settings-actions">
              <button className="modal-button modal-button-cancel" disabled={busy !== null} onClick={() => handleCopy(share)}>
                {copied === share.token ? 'Copied!' : 'Copy link'}
              </button>
              <button className="modal-button modal-button-cancel" disabled={busy !== null} onClick={() => setManaging({ show: true, share })}>
                Manage
              </button>
              <button className="modal-button modal-button-delete" disabled={busy !== null} onClick={() => handleRemove(share)}>
                {busy === share.token ? 'Removing…' : 'Remove'}
              </button>
            </div>
          </div>
        ))}
      </section>

      <ShareModal
        show={managing.show}
        initialShare={managing.share}
        onChanged={load}
        onClose={() => setManaging((m) => ({ ...m, show: false }))}
      />
    </div>
  );
}
