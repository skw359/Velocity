import { useState, useEffect, useRef } from 'react';
import { apiGetShare, apiCreateShare, apiCreateSelectionShare, apiUpdateShare, apiRevokeShare } from '../../api/fetch';
import { useModalTransition } from '../../hooks/useModalTransition';
import { copyText } from '../../utils/clipboard';
import { formatDate } from '../../utils/format';

const PASSWORD_MIN_LENGTH = 6;
const EXPIRY_PRESETS = [
  { value: '1', label: 'In 1 day', days: 1 },
  { value: '7', label: 'In 7 days', days: 7 },
  { value: '30', label: 'In 30 days', days: 30 },
];

function localDateValue(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// `items` ([{ name, path, drive }]) shares a multi-selection as one link instead of one item.
// `initialShare` opens an existing link directly, skipping the lookup.
export default function ShareModal({ show, name, type, path, drive, items, initialShare, onClose, onChanged }) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [share, setShare] = useState(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(null);
  const [pickingDate, setPickingDate] = useState(false);
  const [editingPassword, setEditingPassword] = useState(false);
  const [password, setPassword] = useState('');
  const copyTimer = useRef(null);

  const { mounted, visible } = useModalTransition(show);

  // On open, look up whether this item already has a share link. A selection skips the
  // lookup: creating its link hands back the existing one.
  useEffect(() => {
    if (!show || (!name && !items && !initialShare)) return;
    setShare(initialShare || null);
    setCopied(false);
    setError(null);
    setPickingDate(false);
    setEditingPassword(false);
    setPassword('');
    if (items || initialShare) { setLoading(false); return; }
    setLoading(true);
    let cancelled = false;
    (async () => {
      try {
        const { share } = await apiGetShare(name, path, drive);
        if (!cancelled) setShare(share);
      } catch (e) {
        if (!cancelled) console.error('Share lookup failed:', e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [show, name, path, drive, items, initialShare]);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  if (!mounted) return null;

  const fullUrl = share ? `${window.location.origin}${share.url}` : '';
  const isPublic = share?.access === 'public';
  const displayName = initialShare ? initialShare.name : items ? `${items.length} items` : name;
  const kind = initialShare ? initialShare.type : items ? 'selection' : type;
  const noun = kind === 'selection' ? 'items' : kind === 'folder' ? 'folder' : 'file';
  const these = kind === 'selection' ? 'these' : 'this';

  const handleCreate = async () => {
    setBusy(true);
    try {
      const { share } = items ? await apiCreateSelectionShare(items) : await apiCreateShare(name, path, drive);
      setShare(share);
      onChanged?.();
    } catch (e) {
      alert(e.message || 'Could not create share link.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    const ok = await copyText(fullUrl);
    if (ok) {
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } else {
      alert('Could not copy automatically. Select the link and copy it manually.');
    }
  };

  const applyChange = async (changes, optimistic) => {
    const prev = share;
    if (optimistic) setShare({ ...share, ...optimistic });
    setSaving(true);
    setError(null);
    try {
      const { share: updated } = await apiUpdateShare(share.token, changes);
      setShare(updated);
      onChanged?.();
      return true;
    } catch (e) {
      setShare(prev);
      setError(e.message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleToggleAccess = (e) => {
    const access = e.target.checked ? 'public' : 'restricted';
    applyChange({ access }, { access });
  };

  const handleExpiryChoice = async (e) => {
    const choice = e.target.value;
    if (choice === 'never') {
      setPickingDate(false);
      if (share.expiresAt) applyChange({ expiresAt: null });
      return;
    }
    if (choice === 'date') {
      setPickingDate(true);
      return;
    }
    const preset = EXPIRY_PRESETS.find((p) => p.value === choice);
    const expiresAt = new Date(Date.now() + preset.days * 86400000).toISOString();
    if (await applyChange({ expiresAt })) setPickingDate(false);
  };

  const handleExpiryDate = async (e) => {
    if (!e.target.value) return;
    // The link works through the whole of the chosen day.
    const expiresAt = new Date(`${e.target.value}T23:59:59.999`).toISOString();
    if (await applyChange({ expiresAt })) setPickingDate(false);
  };

  const handlePasswordToggle = (e) => {
    setError(null);
    if (e.target.checked) {
      setEditingPassword(true);
    } else if (share.hasPassword) {
      setEditingPassword(false);
      applyChange({ password: null });
    } else {
      setEditingPassword(false);
      setPassword('');
    }
  };

  const handleSavePassword = async (e) => {
    e.preventDefault();
    if (await applyChange({ password })) {
      setEditingPassword(false);
      setPassword('');
    }
  };

  const handleRevoke = async () => {
    setBusy(true);
    try {
      await apiRevokeShare(share.token);
      setShare(null);
      setCopied(false);
      onChanged?.();
      if (initialShare) onClose();
    } catch (e) {
      alert(e.message || 'Could not remove share link.');
    } finally {
      setBusy(false);
    }
  };

  const expiryChoice = share?.expiresAt || pickingDate ? 'date' : 'never';
  const expiryText = !share?.expiresAt
    ? 'The link works until you remove it.'
    : share.expired
      ? `This link expired on ${formatDate(share.expiresAt)}. Pick a new date to turn it back on.`
      : `The link stops working on ${formatDate(share.expiresAt)}.`;

  return (
    <div className={`modal-overlay${visible ? ' show' : ''}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="share-modal">
        <div className="file-modal-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="18" cy="5" r="3"></circle>
            <circle cx="6" cy="12" r="3"></circle>
            <circle cx="18" cy="19" r="3"></circle>
            <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line>
            <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line>
          </svg>
        </div>
        <h3 className="modal-title">Share</h3>
        <p className="share-subtitle">{displayName}</p>

        {loading ? (
          <p className="share-status">Loading…</p>
        ) : !share ? (
          <>
            <p className="share-status">
              Create a link to share {these} {noun}. You control who can open it.
            </p>
            <div className="modal-buttons">
              <button className="modal-button modal-button-cancel" disabled={busy} onClick={onClose}>Cancel</button>
              <button className="modal-button modal-button-delete" disabled={busy} onClick={handleCreate}>
                {busy ? 'Creating…' : 'Create share link'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="share-link-row">
              <input
                className="share-link-input"
                type="text"
                readOnly
                value={fullUrl}
                onFocus={(e) => e.target.select()}
              />
              <button className="share-copy-btn" onClick={handleCopy}>
                {copied ? 'Copied!' : 'Copy'}
              </button>
            </div>

            <div className="share-options">
              <div className="share-access-row">
                <div className="share-access-info">
                  <span className="share-access-label">Anyone with the link can view</span>
                  <span className="share-access-desc">
                    {isPublic
                      ? `Anyone with this link can open and view ${these} ${noun}, no account needed.`
                      : `Only you can open this link while signed in. Turn on to let anyone view ${these} ${noun}.`}
                  </span>
                </div>
                <label className="toggle-switch">
                  <input type="checkbox" checked={isPublic} disabled={saving} onChange={handleToggleAccess} aria-label="Anyone with the link can view" />
                  <span className="toggle-slider"></span>
                </label>
              </div>

              <div className="share-access-row share-option-stack">
                <div className="share-option-head">
                  <div className="share-access-info">
                    <span className="share-access-label">Link expires</span>
                    <span className={`share-access-desc${share.expired ? ' share-access-warning' : ''}`}>{expiryText}</span>
                  </div>
                  <select className="share-select" value={expiryChoice} disabled={saving} onChange={handleExpiryChoice} aria-label="Link expires">
                    <option value="never">Never</option>
                    {EXPIRY_PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                    <option value="date">On a date…</option>
                  </select>
                </div>
                {expiryChoice === 'date' && (
                  <input
                    className="share-link-input"
                    type="date"
                    aria-label="Expiry date"
                    min={localDateValue(Date.now())}
                    value={share.expiresAt && !share.expired ? localDateValue(share.expiresAt) : ''}
                    disabled={saving}
                    onChange={handleExpiryDate}
                  />
                )}
              </div>

              <div className="share-access-row share-option-stack">
                <div className="share-option-head">
                  <div className="share-access-info">
                    <span className="share-access-label">Require a password</span>
                    <span className="share-access-desc">
                      {share.hasPassword
                        ? "Visitors must enter the password before they see anything. You don't need it."
                        : 'Ask visitors for a password before they see anything.'}
                    </span>
                  </div>
                  <label className="toggle-switch">
                    <input type="checkbox" checked={share.hasPassword || editingPassword} disabled={saving} onChange={handlePasswordToggle} aria-label="Require a password" />
                    <span className="toggle-slider"></span>
                  </label>
                </div>
                {editingPassword ? (
                  <>
                    <form className="share-link-row share-password-form" onSubmit={handleSavePassword}>
                      <input
                        className="share-link-input"
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        aria-label="Link password"
                        placeholder={`At least ${PASSWORD_MIN_LENGTH} characters`}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoFocus
                      />
                      <button className="share-copy-btn" type="submit" disabled={saving || password.length < PASSWORD_MIN_LENGTH}>
                        {saving ? 'Saving…' : 'Save'}
                      </button>
                    </form>
                    {share.hasPassword && (
                      <button className="share-text-btn" onClick={() => { setEditingPassword(false); setPassword(''); }}>
                        Keep the current password
                      </button>
                    )}
                  </>
                ) : share.hasPassword && (
                  <button className="share-text-btn" onClick={() => setEditingPassword(true)}>Change password</button>
                )}
              </div>
            </div>

            {error && <p className="share-error" role="alert">{error}</p>}

            <div className="share-footer">
              <button className="share-revoke-btn" disabled={busy} onClick={handleRevoke}>
                {busy ? 'Removing…' : 'Remove link'}
              </button>
              <button className="modal-button modal-button-delete" onClick={onClose}>Done</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
