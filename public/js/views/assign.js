import { Api } from '../api.js';
import { h, mount, toast, withBusy } from '../dom.js';
import { platformLabel, platformType, statusPill } from '../format.js';

/** Opens the account assignment panel for a member. onSaved(member) runs after a successful save. */
export function openAssignDialog(member, onSaved) {
  const selected = new Set((member.account_ids || []).map(Number));
  const initial = new Set(selected);
  let accounts = [];
  let filtered = [];

  const search = h('input', { class: 'input', type: 'search', placeholder: '搜索名称、邮箱或 ID', 'aria-label': '搜索账号', autocomplete: 'off' });
  const platformSel = h('select', { class: 'input', 'aria-label': '按平台筛选' }, h('option', { value: '', text: '全部平台' }));
  const allBox = h('input', { type: 'checkbox' });
  const allText = h('span', { text: '全选筛选结果' });
  const allRow = h('label', { class: 'select-all', hidden: true }, allBox, allText);
  const list = h('ul', { class: 'assign-list', 'aria-label': '账号列表' });
  const state = h('div', { class: 'assign-state', role: 'status', text: '加载中...' });
  const counter = h('span', { class: 'grow', 'aria-live': 'polite' });
  const errorBox = h('div', { class: 'form-error dlg-error', role: 'alert', hidden: true }); // in the dialog: a toast would sit behind it
  const cancelBtn = h('button', { type: 'button', class: 'btn', text: '取消' });
  const saveBtn = h('button', { type: 'button', class: 'btn btn-primary', text: '保存', disabled: true });

  const dlg = h('dialog', { class: 'assign', 'aria-labelledby': 'assign-title' },
    h('div', { class: 'assign-head' },
      h('h2', { id: 'assign-title', text: '分配账号' }),
      h('p', { text: member.email }),
    ),
    h('div', { class: 'assign-tools' }, search, platformSel),
    allRow,
    state,
    list,
    errorBox,
    h('div', { class: 'dlg-foot' }, counter, cancelBtn, saveBtn),
  );

  function updateCounter() {
    const known = accounts.length ? accounts.filter((a) => selected.has(a.id)).length : selected.size;
    const missing = selected.size - known;
    counter.textContent = `已选 ${known} 个账号` + (missing > 0 ? `（另有 ${missing} 个已不在网关中，保存时保留）` : '');
    const inView = filtered.filter((a) => selected.has(a.id)).length;
    allBox.checked = filtered.length > 0 && inView === filtered.length;
    allBox.indeterminate = inView > 0 && inView < filtered.length;
    allText.textContent = `全选筛选结果（${filtered.length}）`;
    allRow.hidden = filtered.length === 0;
  }

  function applyFilter() {
    const q = search.value.trim().toLowerCase();
    const p = platformSel.value;
    filtered = accounts.filter((a) => {
      if (p && a.platform !== p) return false;
      if (!q) return true;
      return [a.name, a.email, a.platform, a.type, String(a.id)].some((v) => v && String(v).toLowerCase().includes(q));
    });
    mount(list, filtered.map((a) => {
      const cb = h('input', { type: 'checkbox', checked: selected.has(a.id), dataset: { id: String(a.id) } });
      return h('li', {}, h('label', {},
        cb,
        h('div', {},
          h('div', { class: 'a-name', text: `${a.name || '—'}` }),
          h('div', { class: 'a-sub', text: `${a.email || '无邮箱'} · ${platformType(a)} · ID ${a.id}` }),
        ),
        statusPill(a.status),
      ));
    }));
    if (!accounts.length) { state.hidden = false; state.textContent = '网关中还没有账号。'; }
    else if (!filtered.length) { state.hidden = false; state.textContent = '没有符合条件的账号。'; }
    else state.hidden = true;
    updateCounter();
  }

  list.addEventListener('change', (e) => {
    const cb = e.target;
    if (!(cb instanceof HTMLInputElement) || !cb.dataset.id) return;
    const id = Number(cb.dataset.id);
    if (cb.checked) selected.add(id); else selected.delete(id);
    updateCounter();
  });
  allBox.addEventListener('change', () => {
    const selectAll = allBox.checked;
    filtered.forEach((a) => { if (selectAll) selected.add(a.id); else selected.delete(a.id); });
    list.querySelectorAll('input[type=checkbox]').forEach((cb) => { cb.checked = selectAll; });
    updateCounter();
  });
  search.addEventListener('input', applyFilter);
  platformSel.addEventListener('change', applyFilter);

  const close = () => dlg.close();
  cancelBtn.addEventListener('click', close);
  dlg.addEventListener('cancel', (e) => { if (saveBtn.classList.contains('busy')) e.preventDefault(); });
  dlg.addEventListener('close', () => dlg.remove());

  saveBtn.addEventListener('click', () => withBusy(saveBtn, async () => {
    cancelBtn.disabled = true;
    errorBox.hidden = true;
    const ids = [...selected].sort((a, b) => a - b);
    try {
      const res = await Api.assignAccounts(member.id, ids);
      const updated = res.member || { ...member, account_ids: ids };
      onSaved(updated);
      const added = ids.filter((id) => !initial.has(id)).length;
      const removed = [...initial].filter((id) => !selected.has(id)).length;
      close();
      toast(`已为 ${updated.email} 保存分配：共 ${ids.length} 个账号` + (added || removed ? `（新增 ${added}，移除 ${removed}）` : '') + '。', 'success');
    } catch (err) {
      cancelBtn.disabled = false;
      if (err.status === 401) { close(); return; }
      errorBox.textContent = `保存分配失败：${err.message}`;
      errorBox.hidden = false;
    }
  }, '保存中...'));

  async function load() {
    state.hidden = false;
    mount(state, '加载中...');
    try {
      const data = await Api.adminAccounts();
      if (!dlg.isConnected) return;
      accounts = (Array.isArray(data.accounts) ? data.accounts : []).map((a) => ({ ...a, id: Number(a.id) }));
      const platforms = [...new Set(accounts.map((a) => a.platform).filter(Boolean))].sort();
      mount(platformSel, h('option', { value: '', text: '全部平台' }), platforms.map((p) => h('option', { value: p, text: platformLabel(p) })));
      saveBtn.disabled = false;
      applyFilter();
      search.focus();
    } catch (err) {
      if (err.status === 401) { close(); return; }
      if (!dlg.isConnected) return;
      mount(state,
        h('p', { text: `账号列表加载失败：${err.message}` }),
        h('button', { type: 'button', class: 'btn btn-primary', text: '重试', onclick: (e) => withBusy(e.currentTarget, load, '加载中...') }),
      );
    }
  }

  document.body.appendChild(dlg);
  dlg.showModal();
  updateCounter();
  load();
  return dlg;
}
