import { useState, useEffect, useCallback, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { apiGetDuplicates, apiStartDuplicates, apiCancelDuplicates, apiCleanDuplicates } from '../api/fetch';
import { formatBytes, formatDate, joinPath } from '../utils/format';
import ConfirmModal from './modals/ConfirmModal';

const MB = 1024 * 1024;
const MIN_SIZES = [
  { value: 1, label: 'Any size' },
  { value: MB, label: '1 MB or larger' },
  { value: 10 * MB, label: '10 MB or larger' },
  { value: 100 * MB, label: '100 MB or larger' },
];
const GROUPS = 50;
const POLL_MS = 1000;

const PHASES = {
  listing: 'Listing files',
  comparing: 'Comparing the start of same-size files',
  verifying: 'Comparing full contents',
};

const isActive = (scan) => scan?.status === 'queued' || scan?.status === 'running';
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

function ScanProgress({ scan, onCancel }) {
  const p = scan.progress;
  const percent = p?.bytesTotal > 0 ? Math.min(100, (p.bytesDone / p.bytesTotal) * 100) : null;
  return (
    <div className="settings-row">
      <div className="settings-row-info">
        <span className="settings-label">Scanning {scan.driveName}</span>
        <span className="settings-description">
          {scan.status === 'queued' ? 'Waiting for another scan to finish…' : `${PHASES[p?.phase] || 'Starting'}…`}
          {p && ` ${plural(p.files, 'file')} found.`}
          {percent != null && ` ${formatBytes(p.bytesDone)} of ${formatBytes(p.bytesTotal)} read.`}
        </span>
        <div
          className={`disk-progress${percent == null ? ' indeterminate' : ''}`}
          role="progressbar"
          aria-label="Duplicate scan"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent == null ? undefined : Math.round(percent)}
        >
          <span style={percent == null ? undefined : { width: `${percent}%` }} />
        </div>
      </div>
      <button className="modal-button modal-button-cancel" onClick={onCancel}>Cancel</button>
    </div>
  );
}

function DuplicateGroup({ group, selected, canWrite, onToggle, onShow }) {
  const free = group.files.filter((f) => !f.removing && !selected.has(f.id));
  return (
    <section className="dup-group" aria-label={`${group.copies} copies of ${group.files[0].name}`}>
      <h3>
        {formatBytes(group.size * (group.copies - 1))} extra
        <span>
          {group.copies} copies, {formatBytes(group.size)} each
          {group.copies > group.files.length && `, ${group.files.length} listed`}
        </span>
      </h3>
      <ul>
        {group.files.map((f) => {
          const isLast = free.length === 1 && free[0] === f;
          const full = joinPath(f.path, f.name);
          return (
            <li key={f.id} className="dup-file">
              {canWrite && (
                <input
                  type="checkbox"
                  id={`dup-${f.id}`}
                  checked={selected.has(f.id) || f.removing}
                  disabled={f.removing || isLast}
                  title={isLast ? 'One copy is always kept' : undefined}
                  onChange={() => onToggle(f.id)}
                />
              )}
              <label htmlFor={`dup-${f.id}`}>
                <span className="dup-path">{full}</span>
                <span className="dup-meta">{f.removing ? 'Moving to the trash…' : `Modified ${formatDate(f.mtime)}`}</span>
              </label>
              <button type="button" className="disk-link" aria-label={`Show ${full} in files`} onClick={() => onShow(f.path)}>Show in files</button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default function DuplicateFinder({ active, drive, refreshKey, canWrite, clientId, onOperation, onShowInFiles }) {
  const [scan, setScan] = useState(undefined); // undefined until the first load
  const [minSize, setMinSize] = useState(MB);
  const [selected, setSelected] = useState(() => new Set());
  const [limit, setLimit] = useState(GROUPS);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // { ok, text }

  const load = useCallback(async () => {
    try {
      setScan(await apiGetDuplicates());
    } catch (e) {
      setScan((prev) => prev ?? null);
      setMsg({ ok: false, text: e.message });
    }
  }, []);

  useEffect(() => {
    if (active) load();
  }, [active, load, refreshKey]);

  const scanning = isActive(scan);
  useEffect(() => {
    if (!active || !scanning) return undefined;
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [active, scanning, load]);

  const run = async (action) => {
    setBusy(true);
    setMsg(null);
    try {
      await action();
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const start = () => run(async () => {
    setSelected(new Set());
    setLimit(GROUPS);
    setScan(await apiStartDuplicates(drive, minSize));
  });

  const cancel = () => run(async () => {
    await apiCancelDuplicates();
    await load();
  });

  const shown = scan && scan.drive === drive ? scan : null;
  const result = shown?.status === 'done' ? shown.result : null;
  const chosen = useMemo(() => (result?.groups || []).flatMap((g) => g.files
    .filter((f) => selected.has(f.id) && !f.removing)
    .map((f) => ({ id: f.id, size: g.size }))), [result, selected]);
  const chosenSize = chosen.reduce((sum, f) => sum + f.size, 0);

  const toggle = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  // Files are listed oldest first.
  const selectExtras = (keep) => {
    const next = new Set();
    for (const g of result.groups) {
      const files = g.files.filter((f) => !f.removing);
      const kept = keep === 'oldest' ? files[0] : files.at(-1);
      for (const f of files) if (f !== kept) next.add(f.id);
    }
    setSelected(next);
  };

  const clean = () => {
    setConfirming(false);
    run(async () => {
      const { operation, skipped } = await apiCleanDuplicates(scan.id, chosen.map((f) => f.id), clientId);
      onOperation(operation);
      setSelected(new Set());
      setMsg({
        ok: true,
        text: `Sent ${plural(operation.itemCount, 'file')} to the trash, where they still take up space until you empty it.${skipped ? ` Skipped ${plural(skipped, 'file')} that changed since the scan.` : ''}`,
      });
      await load();
    });
  };

  return (
    <div className="disk-panel">
      <div className="settings-row">
        <div className="settings-row-info">
          <span className="settings-label">Find files with identical contents</span>
          <span className="settings-description">Compares what is inside the files, so names and dates don’t matter. Hidden files, links and the trash are skipped.</span>
        </div>
        <div className="settings-actions">
          <select className="disk-select" aria-label="Smallest file to check" value={minSize} disabled={scanning} onChange={(e) => setMinSize(Number(e.target.value))}>
            {MIN_SIZES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
          <button className="modal-button modal-button-delete" disabled={busy || scanning || scan === undefined} onClick={start}>
            {result ? 'Scan again' : 'Scan'}
          </button>
        </div>
      </div>

      {msg && <p className={`settings-message settings-message-${msg.ok ? 'success' : 'error'}`} role="status">{msg.text}</p>}
      {scanning && <ScanProgress scan={scan} onCancel={cancel} />}
      {shown?.status === 'failed' && <p className="settings-message settings-message-error" role="alert">{shown.error}</p>}
      {shown?.status === 'canceled' && <p className="settings-note">The scan was canceled.</p>}

      {result && result.groups.length === 0 && (
        <p className="settings-note">
          {result.totalGroups > 0 ? 'No duplicates left in this list. Scan again to see the rest.' : `No duplicates left among ${plural(result.filesScanned, 'scanned file')}.`}
        </p>
      )}

      {result && result.groups.length > 0 && (
        <>
          <div className="disk-summary">
            <p>
              <strong>{formatBytes(result.totalWasted)}</strong> taken up by extra copies, in {plural(result.totalGroups, 'set')} of duplicates.
              {result.totalGroups > result.groups.length && ` The ${result.groups.length} largest are listed.`}
            </p>
            <p className="settings-note">Last scanned {formatDate(shown.finishedAt)}. Files in the trash still take up space until you <Link to="/app/trash">empty it</Link>.</p>
          </div>
          {canWrite ? (
            <div className="disk-toolbar">
              <button className="modal-button modal-button-cancel" onClick={() => selectExtras('oldest')}>Select extras, keep oldest</button>
              <button className="modal-button modal-button-cancel" onClick={() => selectExtras('newest')}>Select extras, keep newest</button>
              <button className="modal-button modal-button-cancel" disabled={chosen.length === 0} onClick={() => setSelected(new Set())}>Clear</button>
              <button className="modal-button modal-button-delete" disabled={busy || chosen.length === 0} onClick={() => setConfirming(true)}>
                {chosen.length === 0 ? 'Move to trash' : `Move ${plural(chosen.length, 'file')} to trash (${formatBytes(chosenSize)})`}
              </button>
            </div>
          ) : <p className="settings-note">This drive is read-only for your account, so you can look but not remove anything.</p>}

          {result.groups.slice(0, limit).map((g) => (
            <DuplicateGroup
              key={g.id}
              group={g}
              selected={selected}
              canWrite={canWrite}
              onToggle={toggle}
              onShow={(folder) => onShowInFiles(folder, drive)}
            />
          ))}
          {result.groups.length > limit && (
            <button className="modal-button modal-button-cancel" onClick={() => setLimit(limit + GROUPS)}>
              Show more ({result.groups.length - limit} left)
            </button>
          )}
        </>
      )}

      <ConfirmModal
        show={confirming}
        title="Move duplicates to the trash"
        message={`Move ${plural(chosen.length, 'file')} (${formatBytes(chosenSize)}) to the trash? At least one copy of each stays where it is, and you can restore the others from the Trash.`}
        confirmLabel="Move to trash"
        cancelLabel="Cancel"
        onConfirm={clean}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
