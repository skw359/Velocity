import { useState, useEffect, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import { apiStreamDiskUsage } from '../api/fetch';
import { formatBytes, formatShare, joinPath } from '../utils/format';
import Treemap from './Treemap';

const ROWS = 50;

function DiskBar({ filesLabel, filesSize, trashSize, disk }) {
  const parts = [
    { key: 'files', label: filesLabel, size: filesSize },
    { key: 'trash', label: 'Your trash', size: trashSize },
    { key: 'other', label: 'Everything else on this disk', size: Math.max(0, disk.used - filesSize - trashSize) },
    { key: 'free', label: 'Free', size: Math.max(0, disk.total - disk.used) },
  ];
  const describe = (p) => `${p.label}: ${formatBytes(p.size)} (${formatShare(p.size, disk.total)})`;
  return (
    <div className="disk-bar-block">
      <div className="disk-bar" role="img" aria-label={parts.map(describe).join('; ')}>
        {parts.filter((p) => p.size > 0).map((p) => (
          <span key={p.key} className={`disk-bar-part disk-${p.key}`} style={{ flexGrow: p.size / disk.total }} title={describe(p)} />
        ))}
      </div>
      <ul className="disk-legend">
        {parts.map((p) => (
          <li key={p.key}><span className={`disk-swatch disk-${p.key}`} />{p.label} <strong>{formatBytes(p.size)}</strong></li>
        ))}
      </ul>
      {trashSize > 0 && (
        <p className="settings-note">Files in the trash still take up space. <Link to="/app/trash">Empty the trash</Link> to get it back.</p>
      )}
    </div>
  );
}

// Keyed by drive and path, so opening another folder starts afresh.
export default function FolderSizes({ active, drive, driveLabel, path, onPathChange, refreshKey, canWrite, onDelete, onShowInFiles }) {
  const [data, setData] = useState(null); // { entries, done }
  const [error, setError] = useState(null);
  const [limit, setLimit] = useState(ROWS);
  const [highlighted, setHighlighted] = useState(null);
  const rowsRef = useRef(null);
  const sizesRef = useRef(new Map()); // last known folder sizes, shown while they are measured again

  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    let next = null;
    let frame = 0;
    // Sizes of small folders arrive in bursts; one render per frame is enough.
    const flush = () => { frame = 0; setData(next); setError(null); };
    const onLine = (line) => {
      if (controller.signal.aborted) return;
      if (line.type === 'entries') {
        next = { entries: line.entries.map((e) => ({ ...e, size: e.size ?? sizesRef.current.get(e.name) ?? null })), done: null };
      } else if (line.type === 'size') {
        sizesRef.current.set(line.name, line.size);
        next = { ...next, entries: next.entries.map((e) => (e.name === line.name ? { ...e, size: line.size } : e)) };
      } else {
        next = { ...next, done: line };
      }
      if (!frame) frame = requestAnimationFrame(flush);
    };
    apiStreamDiskUsage(path, drive, controller.signal, onLine).catch((e) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => { controller.abort(); cancelAnimationFrame(frame); };
  }, [active, drive, path, refreshKey]);

  const items = useMemo(() => {
    if (!data) return [];
    const list = [...data.entries];
    if (data.done?.hiddenSize > 0) list.push({ name: 'Hidden and system files', type: 'hidden', size: data.done.hiddenSize });
    return list.sort((a, b) => (b.size ?? -1) - (a.size ?? -1) || a.name.localeCompare(b.name));
  }, [data]);
  const total = useMemo(() => items.reduce((sum, it) => sum + (it.size || 0), 0), [items]);
  const measuring = data ? data.entries.filter((e) => e.size == null).length : 0;

  const select = (item) => {
    if (item.type === 'folder') {
      onPathChange(joinPath(path, item.name));
      return;
    }
    const index = items.indexOf(item);
    setLimit((n) => Math.max(n, index + 1));
    setHighlighted(item.name);
    requestAnimationFrame(() => rowsRef.current?.querySelector('[data-highlighted]')?.scrollIntoView({ block: 'center' }));
  };

  const crumbs = [{ label: driveLabel, path: '/' }];
  for (const part of path.split('/').filter(Boolean)) crumbs.push({ label: part, path: joinPath(crumbs.at(-1).path, part) });

  let progress = '';
  if (!error && measuring > 0) progress = ` so far, measuring ${measuring} folder${measuring === 1 ? '' : 's'}…`;
  else if (!error && data && !data.done) progress = ' so far, measuring…';

  return (
    <div className="disk-panel">
      <div className="disk-crumbs">
        <nav aria-label="Folder">
          {crumbs.map((c, i) => (
            <span key={c.path}>
              {i > 0 && <span className="breadcrumb-separator" aria-hidden="true">/</span>}
              {i === crumbs.length - 1
                ? <span aria-current="page">{c.label}</span>
                : <button type="button" onClick={() => onPathChange(c.path)}>{c.label}</button>}
            </span>
          ))}
        </nav>
        {data && <span className="disk-total">{formatBytes(total)}{progress}</span>}
      </div>

      {error && <p className="settings-message settings-message-error" role="alert">{error}</p>}
      {!data && !error && <p className="settings-note">Loading…</p>}
      {data?.done?.disk && path === '/' && (
        <DiskBar filesLabel={drive === 'internal' ? 'Your files' : 'Files on this drive'} filesSize={total} trashSize={data.done.trashSize} disk={data.done.disk} />
      )}
      {data?.done && items.length === 0 && <p className="settings-note">This folder is empty.</p>}

      {total > 0 && (
        <>
          <Treemap items={items} total={total} onSelect={select} />
          <ul className="disk-legend">
            <li><span className="disk-swatch treemap-folder" />Folders (click to open)</li>
            <li><span className="disk-swatch treemap-file" />Files</li>
            <li><span className="disk-swatch treemap-rest" />Grouped or hidden items</li>
          </ul>
        </>
      )}

      {items.length > 0 && (
        <ul className="disk-rows" ref={rowsRef}>
          {items.slice(0, limit).map((item) => (
            <li
              key={`${item.type}:${item.name}`}
              className={`disk-row${highlighted === item.name ? ' highlighted' : ''}`}
              data-highlighted={highlighted === item.name || undefined}
            >
              <div className="disk-row-main">
                <span className="disk-row-name">
                  <span className={`disk-swatch treemap-${item.type}`} />
                  {item.type === 'folder'
                    ? <button type="button" onClick={() => select(item)}>{item.name}</button>
                    : <span>{item.name}</span>}
                </span>
                <span className="disk-row-size">{item.size == null ? 'Measuring…' : formatBytes(item.size)}</span>
                <span className="disk-row-share">{item.size == null ? '' : formatShare(item.size, total)}</span>
              </div>
              <div className="disk-row-actions">
                {item.type !== 'hidden' && (
                  <>
                    <button type="button" aria-label={`Show ${item.name} in files`} onClick={() => onShowInFiles(path, drive)}>Show in files</button>
                    {canWrite && <button type="button" aria-label={`Move ${item.name} to trash`} onClick={() => onDelete(item.name, path, drive)}>Move to trash</button>}
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {items.length > limit && (
        <button className="modal-button modal-button-cancel" onClick={() => setLimit(limit + ROWS * 4)}>
          Show more ({items.length - limit} left)
        </button>
      )}
    </div>
  );
}
