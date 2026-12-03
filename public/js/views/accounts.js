import { Api } from '../api.js';
import { h, mount, toast, withBusy, toMs, liveText } from '../dom.js';
import { platformType, statusBadge, onOff, capacity, usageWindows } from '../format.js';

const REFRESH_MS = 30_000;
const COLUMNS = ['名称', '邮箱', '平台/类型', '容量', '状态', '调度', '用量窗口'];

export function renderAccounts(container, ctx) {
  let alive = true;
  let lastFetch = 0;
  let loadedOnce = false;
  let failStreak = 0;
  let timer = null;

  const updated = h('span', { class: 'page-meta', 'aria-live': 'off' });
  const refreshBtn = h('button', { type: 'button', class: 'btn btn-sm', text: '刷新' });
  const body = h('div', {}, h('div', { class: 'card empty', text: '加载中...' }));

  mount(container,
    h('div', { class: 'page-head' },
      h('h1', { text: ctx.user.role === 'admin' ? '全部账号' : '我的账号' }),
      updated,
      refreshBtn,
    ),
    body,
  );

  function setUpdated(ms, stale) {
    if (!ms) { updated.textContent = ''; return; }
    updated.dataset.since = String(ms);
    updated.dataset.prefix = stale ? '刷新失败，数据更新于 ' : '更新于 ';
    liveText(updated);
  }

  function renderTable(accounts) {
    if (!accounts.length) {
      mount(body, h('div', { class: 'card empty' },
        h('div', { class: 'empty-title', text: ctx.user.role === 'admin' ? '暂无账号' : '管理员还没有给你分配账号' }),
        h('div', { text: ctx.user.role === 'admin' ? '网关中还没有可显示的账号。' : '分配后会显示在这里，页面每 30 秒自动刷新。' }),
      ));
      return;
    }
    const rows = accounts.map((a) => h('tr', {},
      h('td', { class: 'td-title', 'data-label': COLUMNS[0] }, h('span', { class: 'cell-name', text: a.name || '—' })),
      h('td', { 'data-label': COLUMNS[1] }, h('span', { class: a.email ? '' : 'muted', text: a.email || '—' })),
      h('td', { class: 'nowrap', 'data-label': COLUMNS[2], text: platformType(a) }),
      h('td', { 'data-label': COLUMNS[3] }, capacity(a.capacity)),
      h('td', { 'data-label': COLUMNS[4] }, statusBadge(a.status, a.status_until)),
      h('td', { 'data-label': COLUMNS[5] }, onOff(!!a.schedulable)),
      h('td', { 'data-label': COLUMNS[6] }, usageWindows(a.usage)),
    ));
    mount(body, h('div', { class: 'card table-wrap' },
      h('table', { class: 'data stack' },
        h('caption', { class: 'sr-only', text: `共 ${accounts.length} 个账号` }),
        h('thead', {}, h('tr', {}, COLUMNS.map((c) => h('th', { scope: 'col', text: c })))),
        h('tbody', {}, rows),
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
    try {
      const data = await Api.accounts();
      if (!alive) return;
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      lastFetch = Date.now();
      failStreak = 0;
      loadedOnce = true;
      renderTable(accounts);
      setUpdated(toMs(data.updated_at) || lastFetch, false);
      if (manual) toast(`已刷新，共 ${accounts.length} 个账号。`, 'success');
    } catch (err) {
      if (!alive || err.status === 401) return;
      lastFetch = Date.now(); // wait a full interval before the next automatic try
      failStreak += 1;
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
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
