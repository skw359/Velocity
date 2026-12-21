import { useState, useEffect, useRef, useCallback } from 'react';
import { formatBytes } from '../utils/format';

const CHUNK_SIZE = 10 * 1024 * 1024; // MUST match CHUNK_SIZE in server/files/chunked-upload.js
const MAX_RETRIES = 5;
// The link itself stopped working: paused, expired, removed, or needs the password again.
const LINK_CLOSED = new Set([401, 403, 404, 410]);

function newUploadId() {
  // crypto.randomUUID needs a secure context, and Velocity is often reached over plain http on a LAN.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sendChunk(token, { file, uploadId, index, total, uploader }, onBytes, xhrRef) {
  return new Promise((resolve, reject) => {
    const start = index * CHUNK_SIZE;
    const xhr = new XMLHttpRequest();
    xhrRef.current = xhr;
    xhr.open('POST', `/api/public/share/${encodeURIComponent(token)}/upload-chunk`, true);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onBytes(start + e.loaded); };
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('x-upload-id', uploadId);
    xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name));
    xhr.setRequestHeader('x-chunk-index', String(index));
    xhr.setRequestHeader('x-total-chunks', String(total));
    xhr.setRequestHeader('x-total-file-size', String(file.size));
    if (uploader) xhr.setRequestHeader('x-uploader-name', encodeURIComponent(uploader));
    xhr.onload = () => {
      xhrRef.current = null;
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status === 200) return resolve(body);
      const err = new Error(body.message || `Upload failed (${xhr.status}).`);
      err.status = xhr.status;
      if (typeof body.offset === 'number') err.offset = body.offset;
      reject(err);
    };
    xhr.onerror = () => {
      xhrRef.current = null;
      reject(Object.assign(new Error('The connection dropped.'), { status: 0 }));
    };
    xhr.onabort = () => {
      xhrRef.current = null;
      reject(Object.assign(new Error('Canceled.'), { canceled: true }));
    };
    xhr.send(file.slice(start, Math.min(file.size, start + CHUNK_SIZE)));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isRetryable(err) {
  return err.status === 0 || err.status === 408 || (err.status >= 500 && err.status !== 507);
}

async function uploadFile(token, item, uploader, onBytes, xhrRef, isCanceled) {
  const total = Math.max(1, Math.ceil(item.file.size / CHUNK_SIZE));
  const uploadId = newUploadId();
  let index = 0;
  let failures = 0;
  while (index < total) {
    if (isCanceled()) throw Object.assign(new Error('Canceled.'), { canceled: true });
    try {
      await sendChunk(token, { file: item.file, uploadId, index, total, uploader }, onBytes, xhrRef);
      index++;
      failures = 0;
      onBytes(Math.min(item.file.size, index * CHUNK_SIZE));
    } catch (err) {
      if (err.canceled || failures >= MAX_RETRIES) throw err;
      failures++;
      // The server says where its copy ends: carry on from there.
      if (err.status === 409 && typeof err.offset === 'number') {
        index = Math.floor(err.offset / CHUNK_SIZE);
        continue;
      }
      if (!isRetryable(err)) throw err;
      await sleep(1000 * 2 ** (failures - 1));
    }
  }
}

function UploadIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

function statusText(item) {
  if (item.status === 'done') return 'Sent';
  if (item.status === 'failed') return item.error;
  if (item.status === 'uploading') return `${Math.floor((item.sent / Math.max(1, item.file.size)) * 100)}%`;
  return 'Waiting';
}

// The page a visitor sees for a file request: somewhere to drop files, and how each upload
// is going. It never shows what is already in the folder.
export default function RequestUpload({ token, meta, onLinkClosed }) {
  const [items, setItems] = useState([]);
  const [uploader, setUploader] = useState('');
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState(null);
  // Bumped when a file finishes, so the runner looks again even if the next waiting file is unchanged.
  const [finished, setFinished] = useState(0);
  const inputRef = useRef(null);
  const xhrRef = useRef(null);
  const canceledRef = useRef(new Set());
  const runningRef = useRef(false);
  const uploaderRef = useRef('');
  const nextId = useRef(1);

  useEffect(() => { uploaderRef.current = uploader.trim(); }, [uploader]);

  const update = useCallback((id, changes) => {
    setItems((list) => list.map((it) => (it.id === id ? { ...it, ...changes } : it)));
  }, []);

  const addFiles = useCallback((fileList, skippedFolders = 0) => {
    const files = Array.from(fileList || []);
    if (files.length) {
      setItems((list) => [
        ...list,
        ...files.map((file) => ({ id: nextId.current++, file, sent: 0, status: 'waiting', error: null })),
      ]);
    }
    setNotice(skippedFolders
      ? `Folders can't be sent here. Open ${skippedFolders === 1 ? 'the folder' : 'each folder'} and choose the files inside.`
      : null);
  }, []);

  const waiting = items.find((it) => it.status === 'waiting');

  // One file at a time, in the order they were added.
  useEffect(() => {
    if (!waiting || runningRef.current) return;
    runningRef.current = true;
    const item = waiting;
    update(item.id, { status: 'uploading', sent: 0, error: null });
    let lastShown = 0;
    const onBytes = (sent) => {
      // Progress events arrive far faster than the list needs repainting.
      const now = Date.now();
      if (now - lastShown < 150 && sent < item.file.size) return;
      lastShown = now;
      update(item.id, { sent });
    };
    uploadFile(token, item, uploaderRef.current, onBytes, xhrRef, () => canceledRef.current.has(item.id))
      .then(() => update(item.id, { status: 'done', sent: item.file.size }))
      .catch((err) => {
        if (err.canceled) {
          setItems((list) => list.filter((it) => it.id !== item.id));
        } else if (LINK_CLOSED.has(err.status)) {
          update(item.id, { status: 'failed', error: 'This link stopped taking files.' });
          onLinkClosed();
        } else {
          update(item.id, {
            status: 'failed',
            error: err.status === 507 ? 'Not enough space to receive this file.' : err.message,
          });
        }
      })
      .finally(() => {
        canceledRef.current.delete(item.id);
        runningRef.current = false;
        setFinished((n) => n + 1);
      });
  }, [waiting, finished, token, update, onLinkClosed]);

  const busy = items.some((it) => it.status === 'uploading' || it.status === 'waiting');

  useEffect(() => {
    if (!busy) return;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  useEffect(() => () => xhrRef.current?.abort(), []);

  // Anywhere on the page takes a drop, so a near miss doesn't open the file in the browser.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    const onEnter = (e) => { if (hasFiles(e)) { depth++; setDragging(true); } };
    const onLeave = (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; setDragging(false); } };
    const onOver = (e) => { if (hasFiles(e)) e.preventDefault(); };
    const onDrop = (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const entries = Array.from(e.dataTransfer.items || []);
      const folders = new Set(entries
        .map((it, i) => (it.webkitGetAsEntry?.()?.isDirectory ? i : -1))
        .filter((i) => i >= 0));
      addFiles(Array.from(e.dataTransfer.files).filter((_, i) => !folders.has(i)), folders.size);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [addFiles]);

  const cancel = (item) => {
    if (item.status === 'uploading') {
      canceledRef.current.add(item.id);
      xhrRef.current?.abort();
    } else {
      setItems((list) => list.filter((it) => it.id !== item.id));
    }
  };

  const retry = (item) => update(item.id, { status: 'waiting', sent: 0, error: null });

  const done = items.filter((it) => it.status === 'done');
  const doneBytes = done.reduce((sum, it) => sum + it.file.size, 0);

  return (
    <div className="share-card request-card">
      <div className="request-head">
        <span className="share-head-sub">File request</span>
        <h2 className="share-head-name">{meta.name}</h2>
        {meta.message && <p className="request-message">{meta.message}</p>}
        <p className="request-hint">
          Files you send go straight to the owner. You won't see anything already in this folder.
          {meta.expiresAt && ` This link stops taking files ${new Date(meta.expiresAt).toLocaleDateString()}.`}
        </p>
      </div>

      <label className="request-name">
        <span className="share-access-label">Your name</span>
        <input
          className="share-link-input"
          type="text"
          maxLength={64}
          autoComplete="name"
          placeholder="Optional. Your files go in a folder with this name."
          value={uploader}
          onChange={(e) => setUploader(e.target.value)}
        />
      </label>

      <button
        type="button"
        className={`request-drop${dragging ? ' dragging' : ''}`}
        onClick={() => inputRef.current?.click()}
      >
        <UploadIcon />
        <span className="request-drop-title">Drop files here</span>
        <span className="request-drop-sub">or click to choose them</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
      />
      {notice && <p className="share-error" role="status">{notice}</p>}

      {items.length > 0 && (
        <ul className="request-list">
          {items.map((item) => (
            <li key={item.id} className={`request-item request-item-${item.status}`}>
              <div className="request-item-row">
                <span className="request-item-name" title={item.file.name}>{item.file.name}</span>
                <span className="request-item-size">{formatBytes(item.file.size)}</span>
                <span className="request-item-status">{statusText(item)}</span>
                {item.status === 'failed' && (
                  <button type="button" className="share-text-btn" onClick={() => retry(item)}>Retry</button>
                )}
                {item.status !== 'done' && (
                  <button
                    type="button"
                    className="request-item-remove"
                    aria-label={item.status === 'uploading' ? `Cancel ${item.file.name}` : `Remove ${item.file.name}`}
                    title={item.status === 'uploading' ? 'Cancel' : 'Remove'}
                    onClick={() => cancel(item)}
                  >
                    ×
                  </button>
                )}
              </div>
              {item.status === 'uploading' && (
                <div className="request-progress">
                  <div className="request-progress-bar" style={{ width: `${(item.sent / Math.max(1, item.file.size)) * 100}%` }} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {done.length > 0 && (
        <p className="request-summary" role="status">
          {done.length} file{done.length === 1 ? '' : 's'} sent ({formatBytes(doneBytes)}).
          {!busy && ' You can close this page, or send more.'}
        </p>
      )}
    </div>
  );
}
