import { h, withBusy } from './dom.js';

/**
 * In-page confirmation. action() runs the request: the dialog closes when it resolves, and stays
 * open saying why when it throws. Returns the <dialog>, so a page can close it when it is left.
 */
export function confirmDialog({ title, message, okText, okBusy, danger = false, cancelText = '取消', action }) {
  const okBtn = h('button', { type: 'button', class: danger ? 'btn btn-danger' : 'btn btn-primary', text: okText });
  const cancelBtn = h('button', { type: 'button', class: 'btn', text: cancelText });
  const error = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const dlg = h('dialog', { class: 'confirm', 'aria-labelledby': 'confirm-title' },
    h('div', { class: 'dlg-body' },
      h('h2', { id: 'confirm-title', text: title }),
      h('p', { text: message }),
      error,
    ),
    h('div', { class: 'dlg-foot' }, cancelBtn, okBtn),
  );
  const close = () => { if (dlg.open) dlg.close(); };
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('cancel', (e) => { if (okBtn.disabled) e.preventDefault(); });
  cancelBtn.addEventListener('click', close);
  okBtn.addEventListener('click', () => withBusy(okBtn, async () => {
    cancelBtn.disabled = true;
    error.hidden = true;
    try {
      await action();
      close();
    } catch (err) {
      cancelBtn.disabled = false;
      if (err.status === 401) { close(); return; } // session expired: the API handler already went to login
      error.textContent = `${okText}失败：${err.message}`; // in the dialog: a toast would sit behind it
      error.hidden = false;
    }
  }, okBusy));
  document.body.appendChild(dlg);
  dlg.showModal();
  cancelBtn.focus();
  return dlg;
}
