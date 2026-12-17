import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useModalTransition } from '../../hooks/useModalTransition';

// In-app window.confirm(), portaled to <body> so the caller's UI can't style or clip it.
export default function ConfirmModal({ show, title, message, confirmLabel = 'Yes', cancelLabel = 'No', onConfirm, onCancel, onDismiss = onCancel }) {

  const { mounted, visible } = useModalTransition(show);
  const cancelRef = useRef(null);

  // The safe choice gets focus, again for each follow-up question, and closing hands it back
  // to whatever opened the modal.
  useEffect(() => {
    if (!show) return;
    const opener = document.activeElement;
    cancelRef.current?.focus();
    return () => opener?.focus();
  }, [show, title]);

  useEffect(() => {
    if (!show) return;
    const handler = (e) => { if (e.key === 'Escape') onDismiss(); };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [show, onDismiss]);

  if (!mounted) return null;

  return createPortal(
    <div className={`modal-overlay${visible ? ' show' : ''}`} onClick={(e) => e.target === e.currentTarget && onDismiss()}>
      <div className="modal confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="confirm-modal-title">
        <div className="modal-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </div>
        <h3 className="modal-title" id="confirm-modal-title">{title}</h3>
        <p className="modal-message">{message}</p>
        <div className="modal-buttons">
          <button ref={cancelRef} className="modal-button modal-button-cancel" disabled={!show} onClick={onCancel}>{cancelLabel}</button>
          <button className="modal-button modal-button-delete" disabled={!show} onClick={(e) => { if (e.detail < 2) onConfirm(); }}>{confirmLabel}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
