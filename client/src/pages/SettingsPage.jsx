import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  apiChangePassword, apiListAccounts, apiCreateAccount, apiResetAccountPassword,
  apiSetAccountStatus, apiSetAccountDrives, apiDeleteAccount,
  apiListAppPasswords, apiCreateAppPassword, apiRevokeAppPassword,
  apiUploadAvatar, apiRemoveAvatar, avatarUrl,
} from '../api/fetch';
import DataUsage from '../components/DataUsage';
import SharesPanel from '../components/SharesPanel';
import ConfirmModal from '../components/modals/ConfirmModal';
import { useConfirm } from '../hooks/useConfirm';

const DRIVE_LABEL = { none: 'No access', ro: 'Read only', rw: 'Read & write' };
const AVATAR_TYPES = 'image/jpeg,image/png,image/webp,image/gif,image/avif';
const AVATAR_MAX_BYTES = 10 * 1024 * 1024;

const SECTION_ICONS = {
  account: <><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></>,
  appearance: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></>,
  storage: <><line x1="22" y1="12" x2="2" y2="12" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" /><line x1="6" y1="16" x2="6.01" y2="16" /><line x1="10" y1="16" x2="10.01" y2="16" /></>,
  sharing: <><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></>,
  webdav: <><rect x="2" y="2" width="20" height="8" rx="2" /><rect x="2" y="14" width="20" height="8" rx="2" /><line x1="6" y1="6" x2="6.01" y2="6" /><line x1="6" y1="18" x2="6.01" y2="18" /></>,
  people: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></>,
};

const SECTIONS = [
  { id: 'account', title: 'Account' },
  { id: 'appearance', title: 'Appearance' },
  { id: 'storage', title: 'Storage & data' },
  { id: 'sharing', title: 'Sharing' },
  { id: 'webdav', title: 'Network drive' },
  { id: 'people', title: 'People', ownerOnly: true },
];

// Rows go in one card; status messages after a row stay outside it, under the card.
function SettingsSection({ id, title, description, children }) {
  const items = (Array.isArray(children) ? children : [children]).flat().filter(Boolean);
  const isMessage = (el) => typeof el.props?.className === 'string' && el.props.className.startsWith('settings-message');
  return (
    <section className="settings-section" id={`settings-${id}`} aria-labelledby={`settings-${id}-heading`}>
      <div className="settings-section-head">
        <span className="settings-section-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{SECTION_ICONS[id]}</svg>
        </span>
        <div>
          <h2 className="settings-section-title" id={`settings-${id}-heading`} tabIndex={-1}>{title}</h2>
          {description && <p className="settings-section-description">{description}</p>}
        </div>
      </div>
      <div className="settings-group">{items.filter((el) => !isMessage(el))}</div>
      {items.filter(isMessage)}
    </section>
  );
}

export default function SettingsPage({ active, account, onAccountChange }) {
  const headingRef = useRef(null);
  const [ask, confirmProps] = useConfirm(active);
  const navigate = useNavigate();
  const [lightMode, setLightMode] = useState(() => {
    return localStorage.getItem('velocity-theme') === 'light';
  });

  const [pwOpen, setPwOpen] = useState(false);
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState(null); // { ok, text }

  const avatarInputRef = useRef(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarMsg, setAvatarMsg] = useState(null); // { ok, text }
  const [avatarBroken, setAvatarBroken] = useState(false);
  const avatarSrc = avatarBroken ? null : avatarUrl(account);

  const isOwner = !!(account && account.role === 'owner');
  // null until first opened; after that a closed panel stays mounted, keeping its place.
  const [sharesOpen, setSharesOpen] = useState(null);
  const [accOpen, setAccOpen] = useState(false);
  const [accounts, setAccounts] = useState([]);
  const [accMsg, setAccMsg] = useState(null); // { ok, text }
  const [resetFor, setResetFor] = useState(null); // account id
  const [resetPw, setResetPw] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [signupOpen, setSignupOpen] = useState(null); // unknown until the accounts load
  const [newName, setNewName] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newDrives, setNewDrives] = useState('ro');
  const [createBusy, setCreateBusy] = useState(false);

  const davAddress = `${window.location.origin}/dav/`;
  const davPlainHttp = window.location.protocol === 'http:';
  const davLinuxAddress = `${davPlainHttp ? 'dav' : 'davs'}://${window.location.host}/dav/`;
  const [davHelpOpen, setDavHelpOpen] = useState(false);
  const [davOpen, setDavOpen] = useState(false);
  const [appPasswords, setAppPasswords] = useState([]);
  const [apName, setApName] = useState('');
  const [apAccountPw, setApAccountPw] = useState('');
  const [apBusy, setApBusy] = useState(false);
  const [apSecret, setApSecret] = useState(null); // { name, secret }, shown once
  const [davMsg, setDavMsg] = useState(null); // { ok, text }

  const sections = useMemo(() => SECTIONS.filter((s) => !s.ownerOnly || isOwner), [isOwner]);
  const [currentSection, setCurrentSection] = useState(SECTIONS[0].id);
  // A section picked from the menu stays current until the user scrolls by hand: one near
  // the bottom cannot reach the top of the window, and would lose to the last section.
  const pickedSectionRef = useRef(null);
  const layoutRef = useRef(null);

  useEffect(() => {
    if (!active) return undefined;
    const onScroll = () => {
      if (pickedSectionRef.current) { setCurrentSection(pickedSectionRef.current); return; }
      let id = sections[0].id;
      for (const s of sections) {
        const el = document.getElementById(`settings-${s.id}`);
        if (el && el.getBoundingClientRect().top <= 120) id = s.id;
      }
      // The last sections may be too short to reach the top of the window.
      const atBottom = window.scrollY > 0
        && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      setCurrentSection(atBottom ? sections[sections.length - 1].id : id);
    };
    const release = () => { pickedSectionRef.current = null; };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('wheel', release, { passive: true });
    window.addEventListener('touchstart', release, { passive: true });
    window.addEventListener('keydown', release);
    const resize = new ResizeObserver(onScroll);
    if (layoutRef.current) resize.observe(layoutRef.current);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('wheel', release);
      window.removeEventListener('touchstart', release);
      window.removeEventListener('keydown', release);
      resize.disconnect();
    };
  }, [active, sections]);

  useEffect(() => {
    if (active) {
      headingRef.current?.focus({ preventScroll: true });
      window.scrollTo({ top: 0 });
    }
  }, [active]);

  useEffect(() => {
    if (lightMode) {
      document.body.setAttribute('data-theme', 'light');
      localStorage.setItem('velocity-theme', 'light');
    } else {
      document.body.removeAttribute('data-theme');
      localStorage.setItem('velocity-theme', 'dark');
    }
  }, [lightMode]);

  const refreshAccounts = useCallback(async () => {
    try {
      const data = await apiListAccounts();
      setAccounts(data.accounts || []);
      setSignupOpen(!!data.signupOpen);
    } catch (e) { setAccMsg({ ok: false, text: e.message || 'Could not load accounts.' }); }
  }, []);

  const refreshAppPasswords = useCallback(async () => {
    try {
      const data = await apiListAppPasswords();
      setAppPasswords(data.passwords || []);
    } catch (e) { setDavMsg({ ok: false, text: e.message || 'Could not load app passwords.' }); }
  }, []);

  const handleCreateAppPassword = async () => {
    setApBusy(true);
    setDavMsg(null);
    try {
      const { password, secret } = await apiCreateAppPassword(apName.trim(), apAccountPw);
      setApSecret({ name: password.name, secret });
      setApName(''); setApAccountPw('');
      await refreshAppPasswords();
    } catch (e) {
      setDavMsg({ ok: false, text: e.message || 'Could not create the app password.' });
    } finally {
      setApBusy(false);
    }
  };

  const revokeAppPassword = async (entry) => {
    setDavMsg(null);
    try {
      await apiRevokeAppPassword(entry.id);
      setDavMsg({ ok: true, text: `Revoked '${entry.name}'.` });
      await refreshAppPasswords();
    } catch (e) {
      setDavMsg({ ok: false, text: e.message || 'Could not revoke that app password.' });
    }
  };

  const handleRevokeAppPassword = (entry) => ask({
    title: 'Revoke app password',
    message: <>Revoke <span className="modal-filename">{entry.name}</span>? Any device using it is cut off at its next request.</>,
    confirmLabel: 'Revoke',
    onConfirm: () => revokeAppPassword(entry),
  });

  const handleCreateAccount = async () => {
    if (newPw.length < 8) { setAccMsg({ ok: false, text: 'Password must be at least 8 characters.' }); return; }
    setCreateBusy(true);
    setAccMsg(null);
    try {
      const { account: created } = await apiCreateAccount(newName.trim(), newPw, newDrives);
      setAccMsg({ ok: true, text: `Created '${created.username}'. Pass the password on however you normally would.` });
      setNewName(''); setNewPw(''); setNewDrives('ro');
      await refreshAccounts();
    } catch (e) {
      setAccMsg({ ok: false, text: e.message || 'Could not create the account.' });
    } finally {
      setCreateBusy(false);
    }
  };

  const handleAvatarChosen = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setAvatarMsg(null);
    if (file.size > AVATAR_MAX_BYTES) { setAvatarMsg({ ok: false, text: 'That picture is over 10 MB.' }); return; }
    setAvatarBusy(true);
    try {
      const { account: updated } = await apiUploadAvatar(file);
      setAvatarBroken(false);
      onAccountChange?.(updated);
      setAvatarMsg({ ok: true, text: 'Profile picture updated.' });
    } catch (err) {
      setAvatarMsg({ ok: false, text: err.message || 'Could not upload that picture.' });
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleRemoveAvatar = async () => {
    setAvatarMsg(null);
    setAvatarBusy(true);
    try {
      const { account: updated } = await apiRemoveAvatar();
      onAccountChange?.(updated);
      setAvatarMsg({ ok: true, text: 'Profile picture removed.' });
    } catch (err) {
      setAvatarMsg({ ok: false, text: err.message || 'Could not remove your picture.' });
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleChangePassword = async () => {
    setPwMsg(null);
    if (pwNew.length < 8) { setPwMsg({ ok: false, text: 'New password must be at least 8 characters.' }); return; }
    if (pwNew !== pwConfirm) { setPwMsg({ ok: false, text: 'New passwords do not match.' }); return; }
    setPwBusy(true);
    try {
      const { revokedAppPasswords } = await apiChangePassword(pwCurrent, pwNew);
      setPwMsg({ ok: true, text: revokedAppPasswords ? `Password changed. ${revokedAppPasswords} app password(s) were revoked.` : 'Password changed.' });
      if (revokedAppPasswords) { setAppPasswords([]); setApSecret(null); }
      setPwCurrent(''); setPwNew(''); setPwConfirm('');
      setPwOpen(false);
    } catch (e) {
      setPwMsg({ ok: false, text: e.message || 'Password change failed.' });
    } finally {
      setPwBusy(false);
    }
  };

  const handleResetPassword = async (id) => {
    if (resetPw.length < 8) { setAccMsg({ ok: false, text: 'Password must be at least 8 characters.' }); return; }
    setResetBusy(true);
    setAccMsg(null);
    try {
      await apiResetAccountPassword(id, resetPw);
      setAccMsg({ ok: true, text: 'Password reset. Pass the new one on however you normally would.' });
      setResetPw('');
      setResetFor(null);
    } catch (e) {
      setAccMsg({ ok: false, text: e.message || 'Could not reset that password.' });
    } finally {
      setResetBusy(false);
    }
  };

  const handleStatus = async (acc) => {
    const next = acc.status === 'active' ? 'suspended' : 'active';
    setAccMsg(null);
    try {
      await apiSetAccountStatus(acc.id, next);
      await refreshAccounts();
    } catch (e) {
      setAccMsg({ ok: false, text: e.message || 'Could not change that account.' });
    }
  };

  const handleDrives = async (acc) => {
    const next = acc.externalDrives === 'none' ? 'ro' : acc.externalDrives === 'ro' ? 'rw' : 'none';
    setAccMsg(null);
    try {
      await apiSetAccountDrives(acc.id, next);
      await refreshAccounts();
    } catch (e) {
      setAccMsg({ ok: false, text: e.message || 'Could not change drive access.' });
    }
  };

  const deleteAccount = async (acc, deleteFiles) => {
    setAccMsg(null);
    try {
      await apiDeleteAccount(acc.id, deleteFiles);
      setAccMsg({ ok: true, text: `Deleted '${acc.username}'${deleteFiles ? ' and their files.' : '. Their files are still on disk.'}` });
      await refreshAccounts();
    } catch (e) {
      setAccMsg({ ok: false, text: e.message || 'Could not delete that account.' });
    }
  };

  // Asked separately: an account can be re-created, deleted files cannot. Dismissing
  // either question leaves the account alone.
  const askAboutFiles = (acc) => ask({
    title: 'Delete their files too?',
    message: <>Also permanently delete every file in <span className="modal-filename">{acc.username}</span>’s storage? This cannot be undone.</>,
    cancelLabel: 'Keep files',
    confirmLabel: 'Delete files',
    onCancel: () => deleteAccount(acc, false),
    onConfirm: () => deleteAccount(acc, true),
  });

  const handleDelete = (acc) => ask({
    title: 'Delete account',
    message: <>Delete the account <span className="modal-filename">{acc.username}</span>? They will be signed out and cannot sign back in.</>,
    confirmLabel: 'Delete account',
    onConfirm: () => askAboutFiles(acc),
  });

  const settingsRow = (label, description, control) => (
    <div className="settings-row">
      <div className="settings-row-info">
        <span className="settings-label">{label}</span>
        <span className="settings-description">{description}</span>
      </div>
      {control}
    </div>
  );

  const goToSection = (id) => {
    const section = document.getElementById(`settings-${id}`);
    if (!section) return;
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    section.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    pickedSectionRef.current = id;
    section.querySelector('h2')?.focus({ preventScroll: true });
    setCurrentSection(id);
  };

  return (
    <div className="settings-page">
      <div className="settings-header">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="settings-header-icon" aria-hidden="true">
          <circle cx="12" cy="12" r="3"></circle>
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
        </svg>
        <div>
          <h1 ref={headingRef} tabIndex={-1} className="settings-title">Settings</h1>
          <p className="settings-subtitle">Manage your account, preferences, storage, and sharing.</p>
        </div>
      </div>

      <div className="settings-layout" ref={layoutRef}>
        <nav className="settings-nav" aria-label="Settings sections">
          {sections.map((s) => (
            <button
              key={s.id} type="button" className="settings-nav-item"
              aria-current={currentSection === s.id ? 'true' : undefined}
              onClick={() => goToSection(s.id)}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{SECTION_ICONS[s.id]}</svg>
              {s.title}
            </button>
          ))}
        </nav>

        <div className="settings-main">
          <SettingsSection id="account" title="Account" description="Who you are signed in as, your profile picture, and your password.">
            {account && (
              <div className="settings-row settings-profile">
                <button
                  type="button" className="settings-avatar settings-avatar-button"
                  disabled={avatarBusy} aria-busy={avatarBusy}
                  aria-label={account.avatarAt ? 'Change profile picture' : 'Upload a profile picture'}
                  title={account.avatarAt ? 'Change picture' : 'Upload picture'}
                  onClick={() => avatarInputRef.current?.click()}
                >
                  {avatarSrc
                    ? <img src={avatarSrc} alt="" onError={() => setAvatarBroken(true)} />
                    : <span aria-hidden="true">{account.username.slice(0, 1).toUpperCase()}</span>}
                  <span className="settings-avatar-overlay" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                    </svg>
                  </span>
                </button>
                <input ref={avatarInputRef} type="file" accept={AVATAR_TYPES} hidden onChange={handleAvatarChosen} />
                <div className="settings-row-info">
                  <span className="settings-account-name">
                    <span className="visually-hidden">Signed in as </span>
                    {account.username}
                    {account.role === 'owner' && <span className="settings-account-tag">owner</span>}
                  </span>
                  <span className="settings-description">
                    External drives: {DRIVE_LABEL[account.externalDrives] || account.externalDrives}
                    {account.avatarAt && (
                      <>
                        {' · '}
                        <button type="button" className="settings-text-link" disabled={avatarBusy} onClick={handleRemoveAvatar}>Remove picture</button>
                      </>
                    )}
                  </span>
                </div>
              </div>
            )}
            {avatarMsg && (
              <p className={`settings-message settings-message-${avatarMsg.ok ? 'success' : 'error'}`} role="status">{avatarMsg.text}</p>
            )}

            {settingsRow(
              'Password',
              'You need your current password. Your other sessions are signed out and your app passwords revoked.',
              <button className="modal-button modal-button-cancel" aria-expanded={pwOpen} aria-controls="settings-password-form" onClick={() => { setPwOpen(!pwOpen); setPwMsg(null); }}>
                {pwOpen ? 'Close' : 'Change'}
              </button>,
            )}
            {pwOpen && (
              <div className="settings-form" id="settings-password-form">
                <input type="password" className="file-input-field" aria-label="Current password" placeholder="Current password" value={pwCurrent} onChange={(e) => setPwCurrent(e.target.value)} autoComplete="current-password" />
                <input type="password" className="file-input-field" aria-label="New password" placeholder="New password" value={pwNew} onChange={(e) => setPwNew(e.target.value)} autoComplete="new-password" />
                <input type="password" className="file-input-field" aria-label="Confirm new password" placeholder="Confirm new password" value={pwConfirm} onChange={(e) => setPwConfirm(e.target.value)} autoComplete="new-password" />
                <button className="modal-button modal-button-delete" disabled={pwBusy || !pwCurrent || !pwNew} onClick={handleChangePassword}>
                  {pwBusy ? 'Saving…' : 'Change password'}
                </button>
              </div>
            )}
            {pwMsg && (
              <p className={`settings-message settings-message-${pwMsg.ok ? 'success' : 'error'}`} role="status">{pwMsg.text}</p>
            )}
          </SettingsSection>

          <SettingsSection id="appearance" title="Appearance" description="How Velocity looks in this browser.">
            <div className="settings-row settings-toggle-row">
              <div className="settings-row-info">
                <span className="settings-label" id="settings-light-mode-label">Light Mode</span>
                <span className="settings-description" id="settings-light-mode-description">Use a light color scheme</span>
              </div>
              <label className="toggle-switch">
                <input
                  type="checkbox"
                  aria-labelledby="settings-light-mode-label"
                  aria-describedby="settings-light-mode-description"
                  checked={lightMode}
                  onChange={(e) => setLightMode(e.target.checked)}
                />
                <span className="toggle-slider"></span>
              </label>
            </div>
          </SettingsSection>

          <SettingsSection id="storage" title="Storage & data" description="What takes up space, and what has moved through this server.">
            {settingsRow(
              'Disk usage',
              'See what takes up space, find duplicate files, and clear out what you don’t need.',
              <button className="modal-button modal-button-cancel" onClick={() => navigate('/app/disk')}>Open</button>,
            )}
            <DataUsage active={active} />
          </SettingsSection>

          <SettingsSection id="sharing" title="Sharing" description="Links you have made to your files and folders.">
            {settingsRow(
              'Shared links',
              'Removing a link stops it working for everyone who has it.',
              <button className="modal-button modal-button-cancel" aria-expanded={!!sharesOpen} aria-controls="settings-shares" onClick={() => setSharesOpen(!sharesOpen)}>
                {sharesOpen ? 'Close' : 'Manage'}
              </button>,
            )}
            {sharesOpen !== null && (
              <div className="settings-form" hidden={!sharesOpen}>
                <SharesPanel active={active && sharesOpen} />
              </div>
            )}
          </SettingsSection>

          <SettingsSection id="webdav" title="Network drive" description="Open your storage from other apps and devices over WebDAV.">
            <div className="settings-row">
              <div className="settings-row-info">
                <span className="settings-label">Address</span>
                <span className="settings-description">Files you delete or replace there go to the trash, as they do here.</span>
                <input
                  type="text" className="file-input-field settings-mono settings-address" aria-label="WebDAV address" readOnly
                  value={davAddress} onFocus={(e) => e.target.select()}
                />
              </div>
              <button className="modal-button modal-button-cancel" aria-expanded={davHelpOpen} aria-controls="settings-webdav-help" onClick={() => setDavHelpOpen(!davHelpOpen)}>
                {davHelpOpen ? 'Hide help' : 'How to connect'}
              </button>
            </div>
            {davHelpOpen && (
              <div className="settings-form" id="settings-webdav-help">
                <ul className="settings-list">
                  <li>
                    <strong>Windows:</strong> in File Explorer choose <em>This PC → Map network drive</em> and enter the address above.
                    The WebClient service must be running. Explorer refuses files over 50 MB until <code>FileSizeLimitInBytes</code> under{' '}
                    <code>HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters</code> is raised (up to 4294967295) and WebClient
                    is restarted; for large files, rclone or a WebDAV app copes better.
                    {davPlainHttp && <> Over plain HTTP, Windows also needs <code>BasicAuthLevel</code> set to 2 in the same place.</>}
                  </li>
                  <li><strong>macOS:</strong> in Finder choose <em>Go → Connect to Server</em> and enter the address above.</li>
                  <li><strong>Linux:</strong> in Files choose <em>Other Locations</em> and enter <code>{davLinuxAddress}</code>.</li>
                  <li><strong>rclone:</strong> add a remote of type <code>webdav</code>, vendor <code>rclone</code> (so files keep their modification times), with the address above.</li>
                  <li><strong>Phones and tablets:</strong> any WebDAV file manager works with the address above.</li>
                  <li>
                    Names are case-sensitive on a Linux server: <em>Report.txt</em> and <em>report.txt</em> can both exist there,
                    but Windows and macOS show only one of them.
                  </li>
                </ul>
              </div>
            )}

            {settingsRow(
              'App passwords',
              `Sign in with your username${account ? ` (${account.username})` : ''} and an app password, never your account password. Give each device its own.`,
              <button className="modal-button modal-button-cancel" aria-expanded={davOpen} aria-controls="settings-webdav" onClick={() => { const n = !davOpen; setDavOpen(n); setDavMsg(null); setApSecret(null); if (n) refreshAppPasswords(); }}>
                {davOpen ? 'Close' : 'Manage'}
              </button>,
            )}
            {davOpen && (
              <div className="settings-form" id="settings-webdav">
                {apSecret ? (
                  <div className="settings-panel">
                    <p>
                      The app password for <strong>{apSecret.name}</strong>. Enter it on that device now: it is not shown again.
                    </p>
                    <input
                      type="text" className="file-input-field settings-mono" aria-label={`App password for ${apSecret.name}`} readOnly
                      value={apSecret.secret} onFocus={(e) => e.target.select()} autoFocus
                    />
                    <button className="modal-button modal-button-cancel" onClick={() => setApSecret(null)}>Done</button>
                  </div>
                ) : (
                  <div className="settings-panel">
                    <p>Create an app password. You need your account password to do it.</p>
                    <input
                      type="text" className="file-input-field" aria-label="App password name" placeholder="Name, such as Work laptop"
                      value={apName} onChange={(e) => setApName(e.target.value)} maxLength={64} autoComplete="off"
                    />
                    <input
                      type="password" className="file-input-field" aria-label="Your account password" placeholder="Your account password"
                      value={apAccountPw} onChange={(e) => setApAccountPw(e.target.value)} autoComplete="current-password"
                    />
                    <button className="modal-button modal-button-delete" disabled={apBusy || !apName.trim() || !apAccountPw} onClick={handleCreateAppPassword}>
                      {apBusy ? 'Creating…' : 'Create app password'}
                    </button>
                  </div>
                )}

                {appPasswords.length === 0 && <p className="settings-note">No app passwords yet.</p>}
                {appPasswords.map((entry) => (
                  <div key={entry.id} className="settings-account">
                    <div className="settings-account-head">
                      <span className="settings-account-name">{entry.name}</span>
                      <span className="settings-account-meta">
                        Created {new Date(entry.createdAt).toLocaleDateString()}
                        {entry.lastUsedAt ? ` · last used ${new Date(entry.lastUsedAt).toLocaleString()}` : ' · never used'}
                      </span>
                    </div>
                    <div className="settings-actions">
                      <button className="modal-button modal-button-delete" onClick={() => handleRevokeAppPassword(entry)}>Revoke</button>
                    </div>
                  </div>
                ))}

                {davPlainHttp && (
                  <p className="settings-note">
                    This server is on plain HTTP, so app passwords cross the network unencrypted: fine on a home network you trust,
                    but use HTTPS for anything else.
                  </p>
                )}
              </div>
            )}
            {davMsg && (
              <p className={`settings-message settings-message-${davMsg.ok ? 'success' : 'error'}`} role="status">{davMsg.text}</p>
            )}
          </SettingsSection>

          {isOwner && (
            <SettingsSection id="people" title="People" description="Accounts on this server. Only the owner sees this section.">
              {settingsRow(
                'Accounts on this server',
                'Add people, reset passwords, and choose who can use external drives. Each account gets storage of its own.',
                <button className="modal-button modal-button-cancel" aria-expanded={accOpen} aria-controls="settings-accounts" onClick={() => { const n = !accOpen; setAccOpen(n); setAccMsg(null); if (n) refreshAccounts(); }}>
                  {accOpen ? 'Close' : 'Manage'}
                </button>,
              )}

              {accOpen && (
                <div className="settings-form" id="settings-accounts">
                  {signupOpen !== null && (
                    <p className="settings-note">
                      {signupOpen
                        ? 'Sign-up is open: anyone who can reach this server can create an account. Suspend or delete the ones that should not be here.'
                        : 'Sign-up is closed, so accounts are added here. (Setting VELOCITY_SIGNUP=open on the server lets people sign themselves up.)'}
                    </p>
                  )}

                  <div className="settings-panel">
                    <p>Add an account. Share the password with its owner, who can change it in Settings.</p>
                    <input
                      type="text" className="file-input-field" aria-label="New account username" placeholder="Username"
                      value={newName} onChange={(e) => setNewName(e.target.value)} autoComplete="off" spellCheck="false"
                    />
                    <input
                      type="password" className="file-input-field" aria-label="New account password"
                      placeholder="Password (at least 8 characters)"
                      value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password"
                    />
                    <select className="file-input-field" aria-label="External drive access" value={newDrives} onChange={(e) => setNewDrives(e.target.value)}>
                      <option value="none">External drives: {DRIVE_LABEL.none}</option>
                      <option value="ro">External drives: {DRIVE_LABEL.ro}</option>
                      <option value="rw">External drives: {DRIVE_LABEL.rw}</option>
                    </select>
                    <button className="modal-button modal-button-delete" disabled={createBusy || !newName.trim() || newPw.length < 8} onClick={handleCreateAccount}>
                      {createBusy ? 'Creating…' : 'Add account'}
                    </button>
                  </div>

                  {accounts.length === 0 && <p className="settings-note">No accounts loaded.</p>}

                  {accounts.map((acc) => (
                    <div key={acc.id} className="settings-account">
                      <div className="settings-account-head">
                        <span className="settings-account-name">
                          {acc.username}
                          {acc.role === 'owner' && <span className="settings-account-tag">owner</span>}
                          {acc.status !== 'active' && <span className="settings-account-tag settings-account-tag-off">suspended</span>}
                        </span>
                        <span className="settings-account-meta">
                          Drives: {DRIVE_LABEL[acc.externalDrives] || acc.externalDrives}
                          {acc.lastLoginAt ? ` · last seen ${new Date(acc.lastLoginAt).toLocaleDateString()}` : ' · never signed in'}
                        </span>
                      </div>

                      <div className="settings-actions">
                        <button className="modal-button modal-button-cancel" onClick={() => { setResetFor(resetFor === acc.id ? null : acc.id); setResetPw(''); setAccMsg(null); }}>
                          {resetFor === acc.id ? 'Close' : 'Reset password'}
                        </button>
                        <button className="modal-button modal-button-cancel" onClick={() => handleDrives(acc)}>
                          Drives: {DRIVE_LABEL[acc.externalDrives] || acc.externalDrives}
                        </button>
                        {acc.role !== 'owner' && (
                          <button className="modal-button modal-button-cancel" onClick={() => handleStatus(acc)}>
                            {acc.status === 'active' ? 'Suspend' : 'Reinstate'}
                          </button>
                        )}
                        {acc.role !== 'owner' && (
                          <button className="modal-button modal-button-delete" onClick={() => handleDelete(acc)}>Delete</button>
                        )}
                      </div>

                      {resetFor === acc.id && (
                        <div className="settings-panel">
                          <p>
                            Set a new password for <strong>{acc.username}</strong>. You do not need their
                            current one. That is what makes this a reset.
                          </p>
                          <input
                            type="password" className="file-input-field" aria-label={`New password for ${acc.username}`}
                            placeholder="New password (at least 8 characters)"
                            value={resetPw} onChange={(e) => setResetPw(e.target.value)} autoComplete="new-password"
                          />
                          <button className="modal-button modal-button-delete" disabled={resetBusy || resetPw.length < 8} onClick={() => handleResetPassword(acc.id)}>
                            {resetBusy ? 'Saving…' : 'Set password'}
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {accMsg && (
                <p className={`settings-message settings-message-${accMsg.ok ? 'success' : 'error'}`} role="status">{accMsg.text}</p>
              )}
            </SettingsSection>
          )}
        </div>
      </div>

      <ConfirmModal {...confirmProps} />
    </div>
  );
}
