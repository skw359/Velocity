import { useState } from 'react';

// State for a <ConfirmModal>: ask() opens it with new wording and handlers, and the returned
// props go on the modal. A handler may call ask() again to put a follow-up question.
export function useConfirm(active) {
  // Kept apart from `open` so the text stays put while the modal fades out.
  const [options, setOptions] = useState(null);
  const [open, setOpen] = useState(false);
  // Leaving the page drops the question, so it is not there on the way back.
  if (!active && open) setOpen(false);

  const ask = (next) => { setOptions(next); setOpen(true); };
  const close = () => setOpen(false);

  return [ask, {
    show: active && open,
    title: options?.title,
    message: options?.message,
    confirmLabel: options?.confirmLabel,
    cancelLabel: options?.cancelLabel ?? 'Cancel',
    onConfirm: () => { close(); options.onConfirm(); },
    onCancel: () => { close(); options.onCancel?.(); },
    onDismiss: close,
  }];
}
