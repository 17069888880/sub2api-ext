import { Api } from '../api.js';
import { h, mount, toast, withBusy, toMs, liveText } from '../dom.js';
import { platformType, statusBadge, onOff, capacity, usageWindows } from '../format.js';
import { confirmDialog } from '../confirm.js';
import { openAddAccountDialog, readFlow } from './add-account.js';

const REFRESH_MS = 30_000;
// The server answers from its stored snapshot and refreshes it behind the answer; while it says
// so, ask again soon instead of waiting for the next regular refresh.
const POLL_MS = 3000;
const MAX_POLLS = 10; // in a row; after that a gateway that stays down is left to the regular refresh
const USAGE_STALE_MS = 2 * 60_000;
const COLUMNS = ['名称', '邮箱', '平台/类型', '容量', '状态', '调度', '用量窗口'];

export function renderAccounts(container, ctx) {
  let alive = true;
  let lastFetch = 0;
  let loadedOnce = false;
  let failStreak = 0;
  let timer = null;
  let polls = 0; // follow-up requests made in a row that were still answered "refreshing"
  let pollTimer = null;
  let snapshotAt = null; // updated_at of the previous answer
  // Authorizations this user started and can still finish, shown as "待授权" rows above the accounts.
  const canAdd = Boolean(ctx.user.can_add_accounts);
  let pending = [];
  let shown = null; // what the table was last drawn from, to draw it again when only the pending rows change
  const dialogs = new Set();

  const updated = h('span', { class: 'page-meta', 'aria-live': 'off' });
  const updating = h('span', { class: 'page-meta', hidden: true, text: '正在更新…' });
  const usageNote = h('p', { class: 'page-note', hidden: true });
  const refreshBtn = h('button', { type: 'button', class: 'btn btn-sm', text: '刷新' });
  const body = h('div', {}, h('div', { class: 'card empty', text: '加载中...' }));
  // A list request that was already on its way when the account was added cannot contain it:
  // let that one end, then ask once more, so the new row shows without waiting for the next refresh.
  const reloadAfterAdd = () => { const again = () => load(); (inflight || Promise.resolve()).then(again, again); };
  const addBtn = canAdd
    ? h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '添加账号', onclick: () => openDialog() })
    : null;

  mount(container,
    h('div', { class: 'page-head' },
      h('h1', { text: ctx.user.role === 'admin' ? '全部账号' : '我的账号' }),
      updated,
      updating,
      refreshBtn,
      addBtn,
    ),
    usageNote,
    body,
  );

  function setUpdated(ms, stale) {
    if (!ms) { updated.textContent = ''; return; }
    updated.dataset.since = String(ms);
    updated.dataset.prefix = stale ? '刷新失败，数据更新于 ' : '更新于 ';
    liveText(updated);
  }

  // Usage is fetched after the list and can lag behind it; say so once it is clearly old.
  function setUsageNote(accounts, usageAt) {
    const ms = toMs(usageAt);
    const show = accounts.length > 0 && (ms ? Date.now() - ms > USAGE_STALE_MS : accounts.some((a) => a.usage));
    usageNote.hidden = !show;
    delete usageNote.dataset.since;
    if (!show) return;
    if (!ms) { usageNote.textContent = '用量数据可能不是最新'; return; }
    usageNote.dataset.since = String(ms);
    usageNote.dataset.prefix = '用量数据更新于 ';
    liveText(usageNote);
  }

  /* ---------- pending authorizations ---------- */

  /** Reads them from the server. A failed read keeps the rows that are shown; the next refresh tries again. */
  async function loadPending() {
    if (!canAdd) return;
    try {
      const data = await Api.oauthPending();
      if (alive) pending = (Array.isArray(data.flows) ? data.flows : []).map(readFlow).filter(Boolean);
    } catch { /* a 401 is dealt with by the API layer */ }
  }

  const redraw = () => { if (shown) renderTable(shown.accounts, shown.usagePending); };
  /** The row button with this data-act, or the page's main button when that row is gone. */
  const actButton = (act) => (act && [...body.querySelectorAll('[data-act]')].find((b) => b.dataset.act === act)) || addBtn || refreshBtn;
  /** After a dialog closed: if the button that opened it was redrawn meanwhile, the focus is nowhere; put it back. */
  const focusBack = (act) => { if (alive && document.activeElement === document.body) actButton(act).focus(); };

  /** The add-account dialog: a new one, or at its second step for a pending authorization (resume). */
  function openDialog(resume) {
    openAddAccountDialog(ctx.user, {
      resume,
      onAdded: reloadAfterAdd,
      onClosed: (added) => {
        focusBack(resume ? `go:${resume.id}` : '');
        // Closed without adding: a link made in the dialog is pending now, and a continued one may have ended.
        if (!added && alive) loadPending().then(redraw);
      },
    });
  }

  function cancelPending(f) {
    const dlg = confirmDialog({
      title: '取消这次授权',
      message: '确定取消吗？取消后这个授权链接就不能用了，已经拿到的授权码也会作废。',
      okText: '取消授权', okBusy: '取消中...', cancelText: '先不取消', danger: true,
      action: async () => {
        let over = '';
        try {
          await Api.oauthCancel(f.id);
        } catch (err) {
          if (!err.body || err.body.flow_ended !== true) throw err;
          over = err.message; // it had ended already (finished, run out, cancelled elsewhere): the row just goes
        }
        if (!alive) return;
        pending = pending.filter((x) => x.id !== f.id);
        redraw();
        toast(over || '已取消这次授权。', over ? 'info' : 'success');
      },
    });
    dialogs.add(dlg);
    dlg.addEventListener('close', () => { dialogs.delete(dlg); focusBack(`cancel:${f.id}`); });
  }

  function pendingRow(f) {
    const what = f.proxy ? `代理 ${f.proxy}` : '不使用代理';
    let validity = '链接还在有效期内';
    if (f.deadline) {
      const left = h('span', { class: 'mono', dataset: { until: String(f.deadline), fmt: 'left' } });
      liveText(left);
      validity = [left, ' 后失效'];
    }
    return h('tr', { class: 'pending-row' },
      h('td', { class: 'td-title', 'data-label': COLUMNS[0] },
        h('span', { class: 'cell-name', text: '新账号' }), ' ', h('span', { class: 'badge st-pending', text: '待授权' }),
      ),
      h('td', { class: 'td-wide', colspan: String(COLUMNS.length - 1) }, h('div', { class: 'pending-info' },
        h('span', { text: what }),
        h('span', { class: 'muted' }, validity),
        h('span', { class: 'row-actions' },
          h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '继续', 'aria-label': `继续授权（${what}）`, dataset: { act: `go:${f.id}` }, onclick: () => openDialog(f) }),
          h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '取消', 'aria-label': `取消授权（${what}）`, dataset: { act: `cancel:${f.id}` }, onclick: () => cancelPending(f) }),
        ),
      )),
    );
  }

  function renderTable(accounts, usagePending) {
    shown = { accounts, usagePending };
    pending = pending.filter((f) => !f.deadline || f.deadline > Date.now()); // a row leaves when its link runs out
    // The rows are built anew each time: a row button that has the keyboard focus gets it back afterwards.
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset.act || '' : null;
    draw(accounts, usagePending);
    if (focused !== null) actButton(focused).focus();
  }

  function draw(accounts, usagePending) {
    if (!accounts.length && !pending.length) {
      mount(body, h('div', { class: 'card empty' },
        h('div', { class: 'empty-title', text: ctx.user.role === 'admin' ? '暂无账号' : '管理员还没有给你分配账号' }),
        h('div', { text: ctx.user.role === 'admin' ? '网关中还没有可显示的账号。' : '分配后会显示在这里，页面每 30 秒自动刷新。' }),
      ));
      return;
    }
    const rows = accounts.map((a) => h('tr', {},
      h('td', { class: 'td-title', 'data-label': COLUMNS[0] },
        h('span', { class: 'cell-name', text: a.name || '—' }),
        ctx.user.role !== 'admin' && a.origin === 'authorized' && [' ', h('span', { class: 'bind-tag own', title: '这个账号是你自己添加的', text: '我添加的' })],
      ),
      h('td', { 'data-label': COLUMNS[1] }, h('span', { class: a.email ? '' : 'muted', text: a.email || '—' })),
      h('td', { class: 'nowrap', 'data-label': COLUMNS[2], text: platformType(a) }),
      h('td', { 'data-label': COLUMNS[3] }, capacity(a.capacity)),
      h('td', { 'data-label': COLUMNS[4] }, statusBadge(a.status, a.status_until)),
      h('td', { 'data-label': COLUMNS[5] }, onOff(!!a.schedulable)),
      h('td', { 'data-label': COLUMNS[6] }, usageWindows(a.usage, usagePending)),
    ));
    mount(body, h('div', { class: 'card table-wrap' },
      h('table', { class: 'data stack' },
        h('caption', { class: 'sr-only', text: `共 ${accounts.length} 个账号${pending.length ? `，另有 ${pending.length} 个待授权` : ''}` }),
        h('thead', {}, h('tr', {}, COLUMNS.map((c) => h('th', { scope: 'col', text: c })))),
        h('tbody', {}, pending.map(pendingRow), rows),
      ),
    ));
  }

  let inflight = null;
  function load(opts) {
    if (!alive) return Promise.resolve();
    if (inflight) return inflight; // a manual tap during an automatic refresh waits for that same request
    inflight = doLoad(opts).finally(() => { inflight = null; });
    return inflight;
  }

  async function doLoad({ manual = false } = {}) {
    clearTimeout(pollTimer); // any request replaces a follow-up that was still waiting
    if (manual) polls = 0;
    try {
      const [data] = await Promise.all([Api.accounts(), loadPending()]);
      if (!alive) return;
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      lastFetch = Date.now();
      failStreak = 0;
      loadedOnce = true;
      // The count starts over when the refresh is done or has at least produced a newer list;
      // while neither happens (gateway down), the follow-ups stop after MAX_POLLS.
      if (data.refreshing !== true || data.updated_at !== snapshotAt) polls = 0;
      snapshotAt = data.updated_at;
      const again = data.refreshing === true && polls < MAX_POLLS;
      // "加载中…" only before usage has arrived for the first time: accounts that simply have no
      // usage would otherwise flip to it during every background refresh.
      renderTable(accounts, again && !data.usage_updated_at);
      setUpdated(toMs(data.updated_at) || lastFetch, false);
      setUsageNote(accounts, data.usage_updated_at);
      updating.hidden = !again;
      if (again) {
        polls += 1;
        pollTimer = setTimeout(() => load(), POLL_MS);
      }
      if (manual) toast(`已刷新，共 ${accounts.length} 个账号。`, 'success');
    } catch (err) {
      if (!alive || err.status === 401) return;
      lastFetch = Date.now(); // wait a full interval before the next automatic try
      failStreak += 1;
      updating.hidden = true;
      if (!loadedOnce) {
        mount(body, h('div', { class: 'card load-error' },
          h('p', { text: `账号列表加载失败：${err.message}` }),
          h('button', { type: 'button', class: 'btn btn-primary', text: '重试', onclick: (e) => withBusy(e.currentTarget, () => load({ manual: true }), '加载中...') }),
        ));
      } else if (updated.dataset.since) {
        setUpdated(Number(updated.dataset.since), true);
      }
      // Announce manual failures always, automatic ones once per failure streak.
      if (manual || failStreak === 1) toast(`刷新账号列表失败：${err.message}`, 'error');
    }
  }

  refreshBtn.addEventListener('click', () => withBusy(refreshBtn, () => load({ manual: true }), '刷新中...'));

  function tick() {
    if (pending.some((f) => f.deadline && f.deadline <= Date.now())) redraw();
    if (!document.hidden && Date.now() - lastFetch >= REFRESH_MS) load();
  }
  function onVisibility() {
    if (!document.hidden) tick();
  }
  timer = setInterval(tick, 1000);
  document.addEventListener('visibilitychange', onVisibility);

  withBusy(refreshBtn, () => load(), '加载中...');

  return () => {
    alive = false;
    clearInterval(timer);
    clearTimeout(pollTimer);
    document.removeEventListener('visibilitychange', onVisibility);
    dialogs.forEach((d) => { if (d.open) d.close(); }); // the add-account dialog closes itself when the page is left
  };
}
