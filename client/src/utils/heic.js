async function displaysNatively(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return true;
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function convertInWorker(buffer, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./heic.worker.js', import.meta.url), { type: 'module' });
    const settle = (fn, value) => {
      worker.terminate();
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => settle(reject, signal.reason);
    signal.addEventListener('abort', onAbort);
    worker.onmessage = ({ data }) => (data.jpeg ? settle(resolve, data.jpeg) : settle(reject, new Error(data.error)));
    worker.onerror = (e) => settle(reject, new Error(e.message || 'The HEIC decoder failed to start'));
    worker.postMessage(buffer, [buffer]);
  });
}

// A blob the browser can show in an <img>: the original where HEIC is supported (Safari),
// otherwise a JPEG. Aborting the signal stops a conversion under way.
export async function heicToDisplayable(blob, signal) {
  if (await displaysNatively(blob)) return blob;
  const buffer = await blob.arrayBuffer();
  signal.throwIfAborted();
  return convertInWorker(buffer, signal);
}
