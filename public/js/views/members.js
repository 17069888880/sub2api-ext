import { Api } from '../api.js';
import { h, mount, toast, withBusy, toMs, formatDateTime, formatAgo } from '../dom.js';
import { templateCandidates, templateLabel, badge } from '../format.js';
import { confirmDialog as openConfirm } from '../confirm.js';
import { menuButton } from '../controls.js';
import { templateSummaryBox } from '../template-summary.js';
import { openAssignDialog } from './assign.js';

const COLS = ['成员', '最后登录', '启用', '已分配账号', '允许添加账号', '参照账号', '并发', '更多操作'];
const TEMPLATE_TIP = '新账号的分组等设置会照抄这个账号；代理和并发不照抄：代理由添加账号的人填写，并发在旁边单独填写';
const CONCURRENCY_RANGE = '并发需要是 1 到 100 之间的整数';
const DEFAULT_CONCURRENCY = 4;

export function renderMembers(container, ctx) {
  let alive = true;
  let members = [];
  // Accounts a member's new account can copy its settings from; null until loaded (or when loading failed).
  let templates = null;
  let templatesFailed = false;
  const rows = new Map(); // id -> tr
  const dialogs = new Set();
  const menus = new Map(); // id -> the row's overflow menu, to close one that is open when the page is left
  const noteTimers = new Map();

  const listBox = h('div', {}, h('div', { class: 'card empty', text: '加载中...' }));
  const countEl = h('span', { class: 'page-meta' });
  const templateError = h('p', { class: 'hint error', role: 'status', hidden: true });
  const listNotes = h('div', { class: 'list-notes', hidden: true },
    h('p', { class: 'hint', text: '打开「允许添加账号」后，成员可以自己授权添加 Claude 账号，添加的账号会直接出现在他的账号列表里。新账号的分组等设置会照抄给他选的「参照账号」；代理和并发不照抄：代理由添加账号的人在添加时填写，并发在这里单独填写。' }),
    // An admin's own flag is false only when the server has no key for this feature.
    ctx.user.can_add_accounts === false && h('p', { class: 'hint', text: '「添加账号」功能还没有开通：服务器没有配置 GATEWAY_OAUTH_KEY。开通前无法打开开关或更换参照账号。' }),
    templateError,
  );

  /* ---------- add form ---------- */
  const emailIn = h('input', { class: 'input', id: 'add-email', type: 'email', autocomplete: 'off', placeholder: '成员在网关登录用的邮箱', required: true, inputmode: 'email', 'aria-describedby': 'add-msg' });
  const noteIn = h('input', { class: 'input', id: 'add-note', type: 'text', autocomplete: 'off', placeholder: '可选', maxlength: '200' });
  const addBtn = h('button', { type: 'submit', class: 'btn btn-primary', text: '添加成员' });
  const addMsg = h('div', { class: 'row-note', id: 'add-msg', role: 'alert' }); // what is wrong with the form, right under it
  const addForm = h('form', { class: 'add-form', novalidate: true },
    h('div', { class: 'field' }, h('label', { for: 'add-email', text: '邮箱' }), emailIn),
    h('div', { class: 'field' }, h('label', { for: 'add-note', text: '备注' }), noteIn),
    addBtn,
  );
  const addFailed = (msg) => { emailIn.setAttribute('aria-invalid', 'true'); addMsg.textContent = msg; };
  emailIn.addEventListener('input', () => { emailIn.removeAttribute('aria-invalid'); addMsg.textContent = ''; });
  addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const email = emailIn.value.trim();
    emailIn.removeAttribute('aria-invalid');
    addMsg.textContent = '';
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      addFailed(email ? '请输入有效的邮箱地址' : '请输入成员的邮箱');
      emailIn.focus();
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
        addFailed(`添加成员失败：${err.message}`);
      }
    }, '添加中...');
  });

  mount(container,
    h('div', { class: 'page-head' }, h('h1', { text: '成员管理' }), h('div', { class: 'page-tools' }, countEl)),
    h('section', { class: 'card card-pad add-card', 'aria-labelledby': 'add-title' },
      h('h2', { class: 'section-title', id: 'add-title', text: '添加成员' }),
      addForm,
      addMsg,
      h('p', { class: 'hint', text: '成员使用网关的邮箱和密码登录本后台，只能看到分配给他的账号（名称和邮箱已脱敏）。成员首次登录后会绑定到对应的网关账号，同邮箱的其他网关账号无法再使用该成员身份。' }),
    ),
    listNotes,
    listBox,
  );

  /* ---------- list ---------- */
  function lastLogin(m) {
    const ms = toMs(m.last_login_at);
    if (!ms) return h('span', { class: 'muted', text: '从未登录' });
    return h('span', { class: 'nowrap', title: formatDateTime(ms), text: formatAgo(ms) });
  }

  /**
   * A short line under one control of a member's row: "已保存" for a moment, or why a change did not
   * go through (that one stays longer). The space for it is always there, so nothing moves when it shows.
   */
  function rowNote(id, key, text, ok) {
    const find = () => rows.get(id)?.querySelector(`[data-note="${key}"]`);
    const el = find();
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('ok', ok);
    el.classList.remove('idle');
    clearTimeout(noteTimers.get(`${id}:${key}`));
    noteTimers.set(`${id}:${key}`, setTimeout(() => { const now = find(); if (now) { now.textContent = now.dataset.idle || ''; now.classList.add('idle'); } }, ok ? 2500 : 9000));
  }
  /** idle: what the line says while it has nothing to report (a quiet fact about the control above it). */
  const noteSlot = (key, idle = '') => h('span', { class: 'row-note idle', role: 'status', dataset: { note: key, idle }, text: idle });

  function renderRow(m) {
    const sw = h('button', {
      type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(!!m.enabled),
      'aria-label': `启用 ${m.email}`, dataset: { ctl: 'enabled' },
    });
    sw.addEventListener('click', () => toggleEnabled(m, sw));

    const noteLine = h('span', { class: 'member-note', text: m.note || '' });
    const memberCell = h('td', { class: 'td-title', 'data-label': COLS[0] },
      h('span', { class: 'cell-line member-id' },
        h('span', { class: 'cell-name', text: m.email }),
        h('span', { title: '成员首次登录后会绑定到对应的网关账号' }, badge(m.bound ? '已绑定' : '未绑定', m.bound ? 'good' : 'off')),
      ),
      noteLine,
      noteSlot('note'),
    );
    const more = menuButton({
      label: `${m.email} 的更多操作`,
      items: [
        { text: '编辑备注', onSelect: () => editNote(m, memberCell, noteLine, more.el) },
        m.bound && { text: '重置绑定', onSelect: () => confirmResetBinding(m) },
        { text: '删除', danger: true, onSelect: () => confirmDelete(m) },
      ],
    });
    menus.set(m.id, more);
    more.el.dataset.ctl = 'more';

    const grantSw = h('button', {
      type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(!!m.can_add_accounts),
      'aria-label': `允许 ${m.email} 添加账号`, dataset: { ctl: 'grant' },
    });
    const templateSel = h('select', { class: 'input tpl-select', 'aria-label': `${m.email} 的参照账号`, title: TEMPLATE_TIP, dataset: { ctl: 'template' } });
    fillTemplateSelect(templateSel, m);
    grantSw.addEventListener('click', () => toggleGrant(m, grantSw, templateSel));
    // What the chosen template contributes, under its select; shown for a new choice at once, before it is saved.
    const summary = templateSummaryBox();
    summary.show(m.add_template_account_id);
    templateSel.addEventListener('change', () => { summary.show(Number(templateSel.value)); changeTemplate(m, grantSw, templateSel); });
    const concIn = h('input', {
      class: 'input conc-input', type: 'number', min: '1', max: '100', step: '1', inputmode: 'numeric', autocomplete: 'off',
      value: String(Number.isSafeInteger(m.add_concurrency) ? m.add_concurrency : DEFAULT_CONCURRENCY),
      'aria-label': `${m.email} 添加的账号的并发`, title: '这个成员添加的新账号的并发（1 到 100）', dataset: { ctl: 'concurrency' },
    });
    concIn.addEventListener('change', () => changeConcurrency(m, concIn));
    concIn.addEventListener('input', () => concIn.removeAttribute('aria-invalid'));

    const tr = h('tr', { dataset: { id: String(m.id) } },
      memberCell,
      h('td', { 'data-label': COLS[1] }, h('div', { class: 'cell-line' }, lastLogin(m))),
      h('td', { 'data-label': COLS[2] }, h('div', { class: 'cell-stack' },
        h('span', { class: 'cell-line switch-wrap' }, sw, h('span', { class: 'sw-text', text: m.enabled ? '已启用' : '已禁用' })),
        noteSlot('enabled'),
      )),
      h('td', { 'data-label': COLS[3] }, h('div', { class: 'cell-line' },
        h('span', { class: 'mono', text: `${(m.account_ids || []).length} 个` }),
        h('button', { type: 'button', class: 'btn btn-sm', text: '分配账号', 'aria-label': `给 ${m.email} 分配账号`, dataset: { ctl: 'assign' }, onclick: () => assign(m) }),
      )),
      h('td', { 'data-label': COLS[4] }, h('div', { class: 'cell-stack' },
        h('span', { class: 'cell-line switch-wrap' }, grantSw, h('span', { class: 'sw-text', text: m.can_add_accounts ? '已允许' : '未允许' })),
        noteSlot('grant', `已添加 ${(m.authorized_account_ids || []).length} 个`),
      )),
      h('td', { 'data-label': COLS[5] }, h('div', {}, h('div', { class: 'cell-stack' }, templateSel, noteSlot('template')), summary.el)),
      h('td', { 'data-label': COLS[6] }, h('div', { class: 'cell-stack conc-cell' }, concIn, noteSlot('concurrency'))),
      h('td', { class: 'td-menu', 'data-label': COLS[7] }, more.el),
    );
    const old = rows.get(m.id);
    if (old && old.parentNode) old.replaceWith(tr);
    rows.set(m.id, tr);
    return tr;
  }

  /** Options of one row's template select: the stored choice stays visible even when it cannot be offered. */
  function fillTemplateSelect(sel, m) {
    const stored = Number.isSafeInteger(m.add_template_account_id) ? m.add_template_account_id : null;
    const value = stored === null ? '' : String(stored);
    sel.removeAttribute('aria-invalid');
    if (templates === null) {
      mount(sel, h('option', { value, text: templatesFailed ? '列表加载失败' : '加载中...' }));
      sel.disabled = true;
      return;
    }
    const known = stored !== null && templates.some((a) => a.id === stored);
    mount(sel,
      stored === null && h('option', { value: '', text: templates.length ? '请选择' : '没有可用的账号', disabled: true, selected: true }),
      stored !== null && !known && h('option', { value, text: `ID ${stored}（已不能参照，请重选）`, selected: true }),
      templates.map((a) => h('option', { value: String(a.id), text: templateLabel(a) })),
    );
    if (known) sel.value = value;
    else if (stored !== null) sel.setAttribute('aria-invalid', 'true');
    sel.disabled = templates.length === 0;
  }

  function refreshTemplateSelects() {
    for (const m of members) {
      const tr = rows.get(m.id);
      // A row that is being saved is redrawn when its request ends.
      const sel = tr && !tr.dataset.saving ? tr.querySelector('[data-ctl="template"]') : null;
      if (sel) fillTemplateSelect(sel, m);
    }
  }

  function renderList() {
    countEl.textContent = members.length ? `共 ${members.length} 个成员` : '';
    listNotes.hidden = !members.length;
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
        h('thead', {}, h('tr', {}, COLS.map((c, i) => h('th', { scope: 'col' }, i === COLS.length - 1 ? h('span', { class: 'sr-only', text: c }) : c)))),
        h('tbody', {}, members.map(renderRow)),
      ),
    ));
  }

  /** Redraws one member's row; the control that had the keyboard focus (data-ctl) gets it back. */
  function replaceMember(updated) {
    const i = members.findIndex((x) => x.id === updated.id);
    if (i >= 0) members[i] = updated;
    const old = rows.get(updated.id);
    const held = old && old.contains(document.activeElement) ? document.activeElement.dataset.ctl : null;
    renderRow(updated);
    if (held) rows.get(updated.id).querySelector(`[data-ctl="${held}"]`)?.focus();
  }

  /* ---------- actions ---------- */
  async function toggleEnabled(m, sw) {
    if (sw.disabled) return;
    const next = !m.enabled;
    const label = sw.parentNode.querySelector('.sw-text');
    const held = document.activeElement === sw;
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
      rowNote(m.id, 'enabled', next ? '已保存' : '已保存，对方无法再查看账号', true);
    } catch (err) {
      if (!alive) return;
      const current = members.find((x) => x.id === m.id);
      if (current) renderRow(current); // back to what the server last told us
      if (err.status !== 401) rowNote(m.id, 'enabled', `没保存：${err.message}`, false);
    }
    if (held) rows.get(m.id)?.querySelector('[data-ctl="enabled"]')?.focus();
  }

  /* "允许添加账号" + "参照账号": saved together; both controls stay locked until the server answers. */
  async function saveGrant(m, patch, sw, sel, key) {
    const refocus = document.activeElement === sw ? 'grant' : document.activeElement === sel ? 'template' : null;
    const tr = rows.get(m.id);
    if (tr) tr.dataset.saving = '1';
    for (const el of [sw, sel]) { el.disabled = true; el.setAttribute('aria-busy', 'true'); }
    sw.classList.add('pending');
    try {
      const { member } = await Api.updateMember(m.id, patch);
      if (!alive) return;
      replaceMember(member);
      rowNote(m.id, key, '已保存', true);
    } catch (err) {
      if (!alive) return;
      const current = members.find((x) => x.id === m.id);
      if (current) renderRow(current); // back to what the server last told us
      if (err.status !== 401) rowNote(m.id, key, `没保存：${err.message}`, false);
    }
    // The row was redrawn: put the keyboard focus back on the control that was used.
    if (refocus) rows.get(m.id)?.querySelector(`[data-ctl="${refocus}"]`)?.focus();
  }

  function toggleGrant(m, sw, sel) {
    if (sw.disabled) return;
    const next = !m.can_add_accounts;
    const patch = { can_add_accounts: next };
    if (next) {
      let why = '';
      if (!sel.value) {
        if (templates === null) why = templatesFailed ? '参照账号列表没有加载出来，请先点列表上方的「重试」' : '参照账号列表还在加载，请稍候再试';
        else if (!templates.length) why = '网关里还没有可以参照的 Anthropic OAuth 账号，暂时无法开启';
        else { why = '请先选择参照账号，再打开开关'; sel.setAttribute('aria-invalid', 'true'); sel.focus(); }
      } else if (templates !== null && !templates.some((a) => String(a.id) === sel.value)) {
        why = '原来的参照账号已经不能用了，请先重新选择一个';
        sel.focus();
      }
      if (why) return rowNote(m.id, 'grant', why, false);
      // The switch and the template go in one request: the server needs a template to turn this on.
      patch.add_template_account_id = Number(sel.value);
    }
    // Turning it off sends the switch alone: that must work even when the template is gone.
    sw.setAttribute('aria-checked', String(next));
    sw.parentNode.querySelector('.sw-text').textContent = next ? '已允许' : '未允许';
    return saveGrant(m, patch, sw, sel, 'grant');
  }

  /** "并发" is saved by itself as soon as the field is left or Enter is pressed, whether or not adding is allowed. */
  async function changeConcurrency(m, input) {
    const raw = input.value.trim();
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < 1 || n > 100) {
      input.setAttribute('aria-invalid', 'true');
      rowNote(m.id, 'concurrency', CONCURRENCY_RANGE, false);
      return;
    }
    if (n === m.add_concurrency) { input.value = String(n); return; }
    const held = document.activeElement === input;
    input.disabled = true;
    input.setAttribute('aria-busy', 'true');
    let note = ['已保存', true];
    try {
      const { member } = await Api.updateMember(m.id, { add_concurrency: n });
      if (!alive) return;
      replaceMember(member);
    } catch (err) {
      if (!alive) return;
      const current = members.find((x) => x.id === m.id);
      if (current) replaceMember(current); // back to what the server last told us
      note = err.status === 401 ? null : [`没保存：${err.message}`, false];
    }
    if (note) rowNote(m.id, 'concurrency', ...note);
    if (held) rows.get(m.id)?.querySelector('[data-ctl="concurrency"]')?.focus();
  }

  function changeTemplate(m, sw, sel) {
    const id = Number(sel.value);
    if (!sel.value || !Number.isSafeInteger(id)) return;
    saveGrant(m, { can_add_accounts: !!m.can_add_accounts, add_template_account_id: id }, sw, sel, 'template');
  }

  /** The note is edited in place, under the email; opener: the menu button, which gets the focus back. */
  function editNote(m, cell, line, opener) {
    if (cell.querySelector('.note-edit')) return;
    const input = h('input', { class: 'input', type: 'text', value: m.note || '', maxlength: '200', placeholder: '备注', 'aria-label': `${m.email} 的备注` });
    const save = h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '保存' });
    const cancel = h('button', { type: 'button', class: 'btn btn-sm', text: '取消' });
    const box = h('div', { class: 'note-edit' }, input, save, cancel);
    const done = () => { box.remove(); line.hidden = false; opener.focus(); };
    const doSave = () => withBusy(save, async () => {
      cancel.disabled = true;
      input.disabled = true;
      try {
        const { member } = await Api.updateMember(m.id, { note: input.value.trim() });
        if (!alive) return;
        replaceMember(member);
        rowNote(m.id, 'note', '已保存', true);
        rows.get(m.id)?.querySelector('[data-ctl="more"]')?.focus();
      } catch (err) {
        cancel.disabled = false;
        input.disabled = false;
        if (err.status === 401) return;
        rowNote(m.id, 'note', `没保存：${err.message}`, false);
        input.focus();
      }
    }, '保存中...');
    save.addEventListener('click', doSave);
    cancel.addEventListener('click', done);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doSave(); }
      if (e.key === 'Escape') { e.preventDefault(); done(); }
    });
    line.hidden = true;
    line.after(box);
    input.focus();
    input.select();
  }

  /** A confirmation opened from this page; it is closed with the page like the other dialogs. */
  function confirmDialog(opts) {
    const dlg = openConfirm(opts);
    dialogs.add(dlg);
    dlg.addEventListener('close', () => dialogs.delete(dlg));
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
      mount(listBox, h('div', { class: 'card load-error', role: 'alert' },
        h('p', { text: `成员列表加载失败：${err.message}` }),
        h('button', { type: 'button', class: 'btn btn-primary', text: '重试', onclick: (e) => withBusy(e.currentTarget, load, '加载中...') }),
      ));
    }
  }

  /** The accounts offered as "参照账号". The member list does not wait for it: the selects fill in when it arrives. */
  async function loadTemplates() {
    const retried = templateError.contains(document.activeElement); // keep the keyboard focus somewhere useful afterwards
    templates = null;
    templatesFailed = false;
    templateError.hidden = true;
    refreshTemplateSelects();
    try {
      const data = await Api.adminAccounts();
      if (!alive) return;
      templates = templateCandidates(data.accounts);
      refreshTemplateSelects();
      if (retried) listBox.querySelector('[data-ctl="template"]:not(:disabled)')?.focus();
    } catch (err) {
      if (!alive || err.status === 401) return;
      templatesFailed = true;
      const retryBtn = h('button', { type: 'button', class: 'link-btn', text: '重试', onclick: loadTemplates });
      mount(templateError, `参照账号列表加载失败：${err.message} `, retryBtn);
      templateError.hidden = false;
      refreshTemplateSelects();
      if (retried) retryBtn.focus();
    }
  }

  load();
  loadTemplates();

  return () => {
    alive = false;
    noteTimers.forEach((t) => clearTimeout(t));
    menus.forEach((m) => m.close());
    dialogs.forEach((d) => { if (d.open) d.close(); d.remove(); });
  };
}
