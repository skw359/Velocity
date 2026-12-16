import { useEffect } from 'react';

// What browsers call a clipboard image that has no file behind it, such as a screenshot.
const UNNAMED_IMAGE = /^image\.\w+$/i;

// e.g. "Screenshot 2026-12-16 143005.png"
function screenshotName(originalName, index) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const extension = originalName.slice(originalName.lastIndexOf('.'));
  return `Screenshot ${date} ${time}${index ? ` (${index + 1})` : ''}${extension}`;
}

// Hands pasted images to onFiles as ready-to-upload Files.
export function usePasteUpload(enabled, onFiles) {
  useEffect(() => {
    if (!enabled) return;
    const handlePaste = (e) => {
      // Text fields keep their own paste, and an open dialog is left undisturbed.
      if (e.target.closest?.('input:not([type="checkbox"]), textarea, [contenteditable="true"]')) return;
      if (document.querySelector('.modal-overlay.show')) return;
      const images = Array.from(e.clipboardData?.files || []).filter(f => f.type.startsWith('image/'));
      if (images.length === 0) return;
      e.preventDefault();
      onFiles(images.map((file, i) => (UNNAMED_IMAGE.test(file.name)
        ? new File([file], screenshotName(file.name, i), { type: file.type })
        : file)));
    };
    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, [enabled, onFiles]);
}
