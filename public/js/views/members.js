import { Api } from '../api.js';
import { h, mount, toast, withBusy, toMs, formatDateTime, formatAgo } from '../dom.js';
import { openAssignDialog } from './assign.js';

const COLS = ['邮箱', '备注', '启用', '最后登录', '已分配账号', '操作'];

export function renderMembers(container) {
  let alive = true;
  let members = [];
  const rows = new Map(); // id -> tr
  const dialogs = new Set();

  const listBox = h('div', {}, h('div', { class: 'card empty', text: '加载中...' }));
  const countEl = h('span', { class: 'page-meta' });

  /* ---------- add form ---------- */
  const emailIn = h('input', { class: 'input', id: 'add-email', type: 'email', autocomplete: 'off', placeholder: '成员在网关登录用的邮箱', required: true, inputmode: 'email' });
  const noteIn = h('input', { class: 'input', id: 'add-note', type: 'text', autocomplete: 'off', placeholder: '可选', maxlength: '200' });
  const addBtn = h('button', { type: 'submit', class: 'btn btn-primary', text: '添加成员' });
  const addForm = h('form', { class: 'add-form', novalidate: true },
    h('div', { class: 'field' }, h('label', { for: 'add-email', text: '邮箱' }), emailIn),
    h('div', { class: 'field' }, h('label', { for: 'add-note', text: '备注' }), noteIn),
    addBtn,
  );
  addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const email = emailIn.value.trim();
    emailIn.removeAttribute('aria-invalid');
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      emailIn.setAttribute('aria-invalid', 'true');
      emailIn.focus();
      toast(email ? '请输入有效的邮箱地址' : '请输入成员的邮箱', 'error');
      return;
    }
    withBusy(addBtn, async () => {
      try {
        const { member } = await Api.createMember(email, noteIn.value.trim());
        if (!alive) return;
        members.push(member);
        emailIn.value = '';
        noteIn.value = '';
        renderList();
        toast(`已添加成员 ${member.email}。`, 'success');
        emailIn.focus();
      } catch (err) {
        if (err.status === 401) return;
        if (err.status === 409) emailIn.setAttribute('aria-invalid', 'true');
        toast(`添加成员失败：${err.message}`, 'error');
      }
    }, '添加中...');
  });

  mount(container,
    h('div', { class: 'page-head' }, h('h1', { text: '成员管理' }), countEl),
    h('section', { class: 'card card-pad add-card', 'aria-labelledby': 'add-title' },
      h('h2', { class: 'section-title', id: 'add-title', text: '添加成员' }),
      addForm,
      h('p', { class: 'hint', text: '成员使用网关的邮箱和密码登录本后台，只能看到分配给他的账号（名称和邮箱已脱敏）。成员首次登录后会绑定到对应的网关账号，同邮箱的其他网关账号无法再使用该成员身份。' }),
    ),
    listBox,
  );

  /* ---------- list ---------- */
  function lastLogin(m) {
    const ms = toMs(m.last_login_at);
    if (!ms) return h('span', { class: 'muted', text: '从未登录' });
    return h('span', { class: 'nowrap', title: formatDateTime(ms), text: formatAgo(ms) });
  }

  function renderRow(m) {
    const sw = h('button', {
      type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(!!m.enabled),
      'aria-label': `启用 ${m.email}`,
    });
    sw.addEventListener('click', () => toggleEnabled(m, sw));

    const noteCell = h('td', { 'data-label': COLS[1] }, h('span', { class: m.note ? '' : 'muted', text: m.note || '—' }));
    const editBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '编辑备注', onclick: () => editNote(m, noteCell, editBtn) });
    const assignBtn = h('button', { type: 'button', class: 'btn btn-sm', text: '分配账号', onclick: () => assign(m) });
    const delBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm btn-link-danger', text: '删除', onclick: () => confirmDelete(m) });
    const resetBtn = m.bound ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '重置绑定', onclick: () => confirmResetBinding(m) }) : null;
    const bindTip = '成员首次登录后会绑定到对应的网关账号';
    const bindTag = h('span', { class: `bind-tag ${m.bound ? 'bound' : ''}`, title: bindTip, text: m.bound ? '已绑定' : '未绑定' });

    const tr = h('tr', { dataset: { id: String(m.id) } },
      h('td', { class: 'td-title', 'data-label': COLS[0] }, h('span', { class: 'cell-name', text: m.email }), ' ', bindTag),
      noteCell,
      h('td', { 'data-label': COLS[2] }, h('span', { class: 'switch-wrap' }, sw, h('span', { class: 'muted sw-text', text: m.enabled ? '已启用' : '已禁用' }))),
      h('td', { 'data-label': COLS[3] }, lastLogin(m)),
      h('td', { class: 'mono', 'data-label': COLS[4], text: `${(m.account_ids || []).length} 个` }),
      h('td', { 'data-label': COLS[5] }, h('div', { class: 'row-actions' }, editBtn, assignBtn, resetBtn, delBtn)),
    );
    const old = rows.get(m.id);
    if (old && old.parentNode) old.replaceWith(tr);
    rows.set(m.id, tr);
    return tr;
  }

  function renderList() {
    countEl.textContent = members.length ? `共 ${members.length} 个成员` : '';
    rows.clear();
    if (!members.length) {
      mount(listBox, h('div', { class: 'card empty' },
        h('div', { class: 'empty-title', text: '还没有成员' }),
        h('div', { text: '在上方输入邮箱添加第一个成员。' }),
      ));
      return;
    }
    mount(listBox, h('div', { class: 'card table-wrap' },
      h('table', { class: 'data stack' },
        h('thead', {}, h('tr', {}, COLS.map((c) => h('th', { scope: 'col', text: c })))),
        h('tbody', {}, members.map(renderRow)),
      ),
    ));
  }

  function replaceMember(updated) {
    const i = members.findIndex((x) => x.id === updated.id);
    if (i >= 0) members[i] = updated;
    renderRow(updated);
  }

  /* ---------- actions ---------- */
  async function toggleEnabled(m, sw) {
    if (sw.disabled) return;
    const next = !m.enabled;
    const label = sw.parentNode.querySelector('.sw-text');
    // Optimistic: flip immediately, lock until the server answers.
    sw.setAttribute('aria-checked', String(next));
    label.textContent = next ? '已启用' : '已禁用';
    sw.disabled = true;
    sw.classList.add('pending');
    sw.setAttribute('aria-busy', 'true');
    try {
      const { member } = await Api.updateMember(m.id, { enabled: next });
      if (!alive) return;
      replaceMember(member);
      toast(next ? `已启用 ${member.email}。` : `已禁用 ${member.email}，对方将无法再查看账号。`, 'success');
    } catch (err) {
      sw.setAttribute('aria-checked', String(m.enabled));
      label.textContent = m.enabled ? '已启用' : '已禁用';
      sw.disabled = false;
      sw.classList.remove('pending');
      sw.removeAttribute('aria-busy');
      if (err.status === 401) return;
      toast(`${next ? '启用' : '禁用'}失败，已恢复原状态：${err.message}`, 'error');
    }
  }

  function editNote(m, cell, editBtn) {
    editBtn.disabled = true;
    const input = h('input', { class: 'input', type: 'text', value: m.note || '', maxlength: '200', 'aria-label': `${m.email} 的备注` });
    const save = h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '保存' });
    const cancel = h('button', { type: 'button', class: 'btn btn-sm', text: '取消' });
    const done = () => renderRow(members.find((x) => x.id === m.id) || m);
    const doSave = () => withBusy(save, async () => {
      cancel.disabled = true;
      input.disabled = true;
      try {
        const { member } = await Api.updateMember(m.id, { note: input.value.trim() });
        if (!alive) return;
        replaceMember(member);
        toast('备注已保存。', 'success');
      } catch (err) {
        cancel.disabled = false;
        input.disabled = false;
        if (err.status === 401) return;
        toast(`保存备注失败：${err.message}`, 'error');
        input.focus();
      }
    }, '保存中...');
    save.addEventListener('click', doSave);
    cancel.addEventListener('click', done);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doSave(); }
      if (e.key === 'Escape') { e.preventDefault(); done(); }
    });
    mount(cell, h('div', { class: 'note-edit' }, input, save, cancel));
    input.focus();
    input.select();
  }

  /** In-page confirmation. action() runs the request; return true to close the dialog. */
  function confirmDialog({ title, message, okText, okBusy, danger, action }) {
    const okBtn = h('button', { type: 'button', class: danger ? 'btn btn-danger' : 'btn btn-primary', text: okText });
    const cancelBtn = h('button', { type: 'button', class: 'btn', text: '取消' });
    const dlg = h('dialog', { class: 'confirm', 'aria-labelledby': 'confirm-title' },
      h('div', { class: 'dlg-body' },
        h('h2', { id: 'confirm-title', text: title }),
        h('p', { text: message }),
      ),
      h('div', { class: 'dlg-foot' }, cancelBtn, okBtn),
    );
    const close = () => { if (dlg.open) dlg.close(); };
    dlg.addEventListener('close', () => { dlg.remove(); dialogs.delete(dlg); });
    dlg.addEventListener('cancel', (e) => { if (okBtn.disabled) e.preventDefault(); });
    cancelBtn.addEventListener('click', close);
    okBtn.addEventListener('click', () => withBusy(okBtn, async () => {
      cancelBtn.disabled = true;
      try {
        await action();
        close();
      } catch (err) {
        cancelBtn.disabled = false;
        if (err.status === 401) { close(); return; } // session expired: the API handler already went to login
        toast(`${okText}失败：${err.message}`, 'error');
      }
    }, okBusy));
    document.body.appendChild(dlg);
    dialogs.add(dlg);
    dlg.showModal();
    cancelBtn.focus();
  }

  function confirmDelete(m) {
    confirmDialog({
      title: '删除成员',
      message: `确定删除 ${m.email} 吗？对方将无法再登录本后台，已分配的账号关系也会一并删除。此操作不可恢复。`,
      okText: '删除', okBusy: '删除中...', danger: true,
      action: async () => {
        await Api.deleteMember(m.id);
        if (!alive) return;
        members = members.filter((x) => x.id !== m.id);
        renderList();
        toast(`已删除成员 ${m.email}。`, 'success');
      },
    });
  }

  function confirmResetBinding(m) {
    confirmDialog({
      title: '重置绑定',
      message: `确定重置 ${m.email} 的绑定吗？重置后，下一次用这个邮箱登录的网关账号会重新绑定到该成员。`,
      okText: '重置绑定', okBusy: '重置中...',
      action: async () => {
        const { member } = await Api.updateMember(m.id, { reset_binding: true });
        if (!alive) return;
        replaceMember(member);
        toast(`已重置 ${member.email} 的绑定，下次登录时会重新绑定。`, 'success');
      },
    });
  }

  function assign(m) {
    const dlg = openAssignDialog(m, (member) => {
      if (!alive) return;
      replaceMember(member);
    });
    dialogs.add(dlg);
    dlg.addEventListener('close', () => dialogs.delete(dlg));
  }

  /* ---------- load ---------- */
  async function load() {
    try {
      const data = await Api.members();
      if (!alive) return;
      members = Array.isArray(data.members) ? data.members : [];
      renderList();
    } catch (err) {
      if (!alive || err.status === 401) return;
      toast(`成员列表加载失败：${err.message}`, 'error');
      mount(listBox, h('div', { class: 'card load-error' },
        h('p', { text: `成员列表加载失败：${err.message}` }),
        h('button', { type: 'button', class: 'btn btn-primary', text: '重试', onclick: (e) => withBusy(e.currentTarget, load, '加载中...') }),
      ));
    }
  }
  load();

  return () => {
    alive = false;
    dialogs.forEach((d) => { if (d.open) d.close(); d.remove(); });
  };
}
