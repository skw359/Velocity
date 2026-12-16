import { useState, useEffect, useRef } from 'react';
import { useAppContext } from '../context/AppContext';
import FolderSizes from '../components/FolderSizes';
import DuplicateFinder from '../components/DuplicateFinder';

const TABS = [
  { id: 'sizes', label: 'Folder sizes' },
  { id: 'duplicates', label: 'Duplicates' },
];

export default function DiskUsagePage({ active, account, refreshKey, clientId, onDelete, onOperation, onShowInFiles }) {
  const { state } = useAppContext();
  const headingRef = useRef(null);
  const [tab, setTab] = useState('sizes');
  const [place, setPlace] = useState({ drive: null, path: '/' }); // a null drive follows the file list's

  useEffect(() => {
    if (!active) return;
    headingRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [active]);

  const known = (id) => state.availableDrives.some((d) => d.id === id);
  const drive = place.drive && known(place.drive) ? place.drive : state.currentDrive;
  const path = place.drive === drive ? place.path : '/';
  const driveLabel = state.availableDrives.find((d) => d.id === drive)?.label || 'Internal Storage';
  const canWrite = drive === 'internal' || account?.externalDrives === 'rw';

  return (
    <div className="settings-page disk-page">
      <div className="settings-header">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="settings-header-icon" aria-hidden="true">
          <path d="M21.21 15.89A10 10 0 1 1 8 2.83M22 12A10 10 0 0 0 12 2v10z" />
        </svg>
        <div>
          <h1 ref={headingRef} tabIndex={-1} className="settings-title">Disk usage</h1>
          <p className="settings-subtitle">See what takes up space, and clear out what you don’t need. Anything you remove goes to the trash.</p>
        </div>
      </div>

      <div className="disk-controls">
        <select className="disk-select" aria-label="Drive" value={drive} onChange={(e) => setPlace({ drive: e.target.value, path: '/' })}>
          {state.availableDrives.map((d) => <option key={d.id} value={d.id}>{d.label}{d.letter ? ` (${d.letter})` : ''}</option>)}
        </select>
        <div className="disk-tabs" role="group" aria-label="View">
          {TABS.map((t) => (
            <button key={t.id} type="button" aria-pressed={tab === t.id} onClick={() => setTab(t.id)}>{t.label}</button>
          ))}
        </div>
      </div>

      <div hidden={tab !== 'sizes'}>
        <FolderSizes
          key={`${drive}:${path}`}
          active={active && tab === 'sizes'}
          drive={drive}
          driveLabel={driveLabel}
          path={path}
          onPathChange={(next) => setPlace({ drive, path: next })}
          refreshKey={refreshKey}
          canWrite={canWrite}
          onDelete={onDelete}
          onShowInFiles={onShowInFiles}
        />
      </div>
      <div hidden={tab !== 'duplicates'}>
        <DuplicateFinder
          active={active && tab === 'duplicates'}
          drive={drive}
          refreshKey={refreshKey}
          canWrite={canWrite}
          clientId={clientId}
          onOperation={onOperation}
          onShowInFiles={onShowInFiles}
        />
      </div>
    </div>
  );
}
