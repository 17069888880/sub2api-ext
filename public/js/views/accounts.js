import { Api } from '../api.js';
import { h, mount, toast, withBusy, toMs, liveText, icon } from '../dom.js';
import { platformLabel, typeLabel, platformType, statusBadge, statusBucket, badge, onOff, capacity, usageMeters, groupChips } from '../format.js';
import { segmented, menuButton } from '../controls.js';
import { confirmDialog } from '../confirm.js';
import { openAddAccountDialog, readFlow } from './add-account.js';

const REFRESH_MS = 30_000;
// The server answers from its stored snapshot and refreshes it behind the answer; while it says
// so, ask again soon instead of waiting for the next regular refresh.
const POLL_MS = 3000;
const MAX_POLLS = 10; // in a row; after that a gateway that stays down is left to the regular refresh
const USAGE_STALE_MS = 2 * 60_000;
// The columns in the order the cells come in a row (what a screen reader walks through); CSS places
// them on screen: name, platform, groups, capacity, status, scheduling, usage.
const COLUMNS = [['name', '名称'], ['status', '状态'], ['usage', '用量'], ['plat', '平台/类型'], ['groups', '分组'], ['cap', '容量'], ['sched', '调度']];
const LABEL = Object.fromEntries(COLUMNS);
const BUCKETS = [['', '全部'], ['ok', '正常'], ['limited', '受限'], ['bad', '异常']];

/** The filter as the address bar holds it: #/accounts?group=4&status=limited&q=ab */
function readFilter() {
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  const group = Number(q.get('group'));
  const status = q.get('status') || '';
  return {
    group: Number.isSafeInteger(group) && group > 0 ? group : null,
    status: BUCKETS.some(([v]) => v === status) ? status : '',
    q: (q.get('q') || '').slice(0, 100),
  };
}

function writeFilter(f) {
  const q = new URLSearchParams();
  if (f.group !== null) q.set('group', String(f.group));
  if (f.status) q.set('status', f.status);
  if (f.q) q.set('q', f.q);
  const s = q.toString();
  // replaceState: the address follows the filter without a new history entry (or a new page load) per keystroke
  history.replaceState(null, '', `#/accounts${s ? `?${s}` : ''}`);
}

export function renderAccounts(container, ctx) {
  const isAdmin = ctx.user.role === 'admin';
  const canAdd = Boolean(ctx.user.can_add_accounts);
  let alive = true;
  let lastFetch = 0;
  let failStreak = 0;
  let timer = null;
  let polls = 0; // follow-up requests made in a row that were still answered "refreshing"
  let pollTimer = null;
  let snapshotAt = null; // updated_at of the previous answer
  let data = null; // { accounts, groups, usagePending, revealed } of the last good answer; null until the first one
  // Admins only: ask the server for names and emails in full. A plain variable on purpose: every load
  // of the page starts masked again (the screen may be shared), nothing remembers the choice.
  let reveal = false;
  let pending = []; // authorizations this user started and can still finish
  const filter = readFilter();
  const opened = new Set(); // phone layout: accounts whose "详情" is open, kept across redraws
  const dialogs = new Set();

  /* ---------- the fixed parts of the page ---------- */
  const updated = h('span', { class: 'page-meta', 'aria-live': 'off' });
  const updating = h('span', { class: 'page-meta updating', hidden: true, text: '正在更新…' });
  const usageNote = h('p', { class: 'page-note', hidden: true });
  const refreshBtn = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': '刷新', title: '刷新' }, icon('refresh'));
  const addBtn = canAdd ? h('button', { type: 'button', class: 'btn btn-primary', text: '添加账号', onclick: () => openDialog() }) : null;
  const tiles = h('div', { class: 'tiles' });
  const pendingBox = h('section', { class: 'card pending', 'aria-label': '待授权', hidden: true });
  // The group filter has two shapes: segments while the groups are few, one dropdown once they are
  // many (CSS picks by the class set in draw() and by the width of the screen).
  let groupItems = []; // [{ value, text, count }] as last drawn; both shapes are filled from it
  const groupSeg = segmented({ label: '按分组筛选', options: [{ value: '', text: '全部' }], value: '', onChange: (v) => setFilter({ group: v === '' ? null : Number(v) }) });
  const groupText = h('span', { class: 'group-menu-text' });
  const groupMenu = menuButton({
    label: '按分组筛选',
    trigger: h('button', { type: 'button', class: 'btn group-menu' }, groupText, icon('chevron')),
    align: 'start',
    search: () => (groupItems.length - 1 > 8 ? '搜索分组' : ''),
    items: () => groupItems.map((g) => ({ text: g.text, count: g.count, checked: g.value === (filter.group === null ? '' : String(filter.group)), onSelect: () => setFilter({ group: g.value === '' ? null : Number(g.value) }) })),
  });
  // The eye, twice: in the 名称 column header of the table, and beside the search field where the list is cards.
  const eyes = new Set();
  function eyeButton(cls, act) {
    const btn = h('button', { type: 'button', class: `btn btn-icon eye ${cls}`, dataset: { act }, onclick: toggleReveal });
    paintEye(btn);
    return btn;
  }
  function paintEye(btn) {
    // The label says what pressing does; the icon shows how things are (struck through: masked).
    const says = reveal ? '隐藏名称和邮箱' : '显示完整名称和邮箱';
    btn.setAttribute('aria-pressed', String(reveal));
    btn.setAttribute('aria-label', says);
    btn.title = says;
    mount(btn, icon(reveal ? 'eye' : 'eye-off'));
  }
  const barEye = isAdmin ? eyeButton('eye-bar', 'reveal-bar') : null;
  const statusSeg = segmented({ label: '按状态筛选', options: BUCKETS.map(([value, text]) => ({ value, text })), value: filter.status, onChange: (v) => setFilter({ status: v }) });
  const search = h('input', { class: 'input search', type: 'search', placeholder: '搜索名称、邮箱、平台', 'aria-label': '搜索账号', autocomplete: 'off', value: filter.q });
  const total = h('span', { class: 'filters-count mono', 'aria-live': 'polite' });
  const clearBtn = h('button', { type: 'button', class: 'link-btn', text: '清除筛选', hidden: true, onclick: () => clearFilter(true) });
  const filters = h('div', { class: 'filters', role: 'search', 'aria-label': '筛选账号' },
    h('div', { class: 'filters-group', hidden: true }, groupSeg.el, groupMenu.el),
    statusSeg.el,
    h('label', { class: 'search-wrap' }, icon('search'), search),
    barEye,
    h('div', { class: 'filters-end' }, total, clearBtn),
  );
  const list = h('div', { class: 'list' });

  mount(container,
    h('div', { class: 'page-head' },
      h('h1', { text: isAdmin ? '全部账号' : '我的账号' }),
      h('div', { class: 'page-tools' }, h('span', { class: 'page-metas' }, updated, updating), refreshBtn, addBtn),
    ),
    usageNote,
    tiles,
    pendingBox,
    filters,
    list,
  );
  search.addEventListener('input', () => setFilter({ q: search.value.trim() }));
  // The header row of the list sticks under the filter bar, whose height depends on how it wraps.
  const sizer = new ResizeObserver(() => container.style.setProperty('--filters-h', `${filters.offsetHeight}px`));
  sizer.observe(filters);

  function setUpdated(ms, stale) {
    if (!ms) { updated.textContent = ''; return; }
    updated.dataset.since = String(ms);
    updated.dataset.prefix = stale ? '刷新失败，数据更新于 ' : '更新于 ';
    updated.classList.toggle('stale', stale);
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

  /* ---------- filter ---------- */

  const active = () => filter.group !== null || filter.status !== '' || filter.q !== '';

  function setFilter(patch) {
    Object.assign(filter, patch);
    writeFilter(filter);
    draw();
  }

  function clearFilter(refocus) {
    search.value = '';
    setFilter({ group: null, status: '', q: '' });
    if (refocus) search.focus(); // the button that was pressed is hidden now
  }

  const inGroup = (a) => filter.group === null || (Array.isArray(a.group_ids) && a.group_ids.includes(filter.group));
  /** Full names are on hand but must not show: the eye was just closed and the masked rows are not here yet. */
  const blanked = () => Boolean(data && data.revealed && !reveal);
  function matches(a) {
    if (filter.status && statusBucket(a.status) !== filter.status) return false;
    if (!filter.q) return true;
    const q = filter.q.toLowerCase();
    // the search matches what is shown: masked text while masked, nothing of the names while they are blanked
    const shown = blanked() ? [] : [a.name, a.email];
    return [...shown, a.platform, a.type, platformType(a)].some((v) => v && String(v).toLowerCase().includes(q));
  }

  function toggleReveal() {
    reveal = !reveal;
    eyes.forEach(paintEye);
    draw(); // closing the eye blanks the full names at once, before the masked rows arrive
    // A request already on its way answers for the old setting and is dropped (see doLoad): ask again after it.
    const again = () => load({ manual: true });
    (inflight || Promise.resolve()).then(again, again);
  }

  /* ---------- pending authorizations ---------- */

  /** Reads them from the server. A failed read keeps what is shown; the next refresh tries again. */
  async function loadPending() {
    if (!canAdd) return;
    try {
      const res = await Api.oauthPending();
      if (alive) pending = (Array.isArray(res.flows) ? res.flows : []).map(readFlow).filter(Boolean);
    } catch { /* a 401 is dealt with by the API layer */ }
  }

  /** The button carrying this data-act, or the page's main button when it is gone. */
  const actButton = (act) => (act && [...container.querySelectorAll('[data-act]')].find((b) => b.dataset.act === act)) || addBtn || refreshBtn;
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
        if (!added && alive) loadPending().then(draw);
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
        draw();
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
      validity = [left, '后失效'];
    }
    return h('li', { class: 'pending-row' },
      h('span', { class: 'pending-what' }, badge('待授权', 'warn'), h('span', { class: 'pending-proxy mono', text: what })),
      h('span', { class: 'pending-left' }, validity),
      h('span', { class: 'row-actions' },
        h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: '继续', 'aria-label': `继续授权（${what}）`, dataset: { act: `go:${f.id}` }, onclick: () => openDialog(f) }),
        h('button', { type: 'button', class: 'btn btn-sm', text: '取消', 'aria-label': `取消授权（${what}）`, dataset: { act: `cancel:${f.id}` }, onclick: () => cancelPending(f) }),
      ),
    );
  }

  /* ---------- drawing ---------- */

  function tile(label, kind, n) {
    return h('div', { class: 'tile' },
      h('div', { class: `tile-label${kind ? ` k-${kind}` : ''}`, text: label }),
      n === null ? h('div', { class: 'skel skel-fig' }) : h('div', { class: 'tile-fig', text: String(n) }),
    );
  }

  function accountRow(a, byId, showGroups) {
    const id = `acct-extra-${a.id}`;
    const open = opened.has(a.id);
    const more = h('button', { type: 'button', class: 'acct-more', 'aria-expanded': String(open), 'aria-controls': id, dataset: { act: `more:${a.id}` } }, '详情', icon('chevron'));
    const row = h('div', { class: `acct${open ? ' open' : ''}`, role: 'row' },
      h('div', { class: 'c-name', role: 'cell' }, blanked()
        ? [h('span', { class: 'skel skel-name' }), h('span', { class: 'skel skel-sub' }), h('span', { class: 'sr-only', text: '正在隐藏名称和邮箱…' })]
        : [
          h('span', { class: 'acct-name' },
            h('span', { class: 'cell-name', text: a.name || '—' }),
            !isAdmin && a.origin === 'authorized' && h('span', { class: 'tag', title: '这个账号是你自己添加的', text: '我添加的' }),
          ),
          h('span', { class: 'acct-email', text: a.email || '无邮箱' }),
        ]),
      h('div', { class: 'c-status', role: 'cell' }, statusBadge(a.status, a.status_until)),
      h('div', { class: 'c-usage', role: 'cell' }, usageMeters(a.usage, data.usagePending)),
      h('div', { class: 'c-more' }, more),
      h('div', { class: 'acct-extra', id },
        h('div', { class: 'c-plat', role: 'cell', 'data-label': LABEL.plat }, h('span', { class: 'plat' }, h('span', { text: platformLabel(a.platform) }), h('span', { class: 'sub', text: typeLabel(a.type) }))),
        showGroups && h('div', { class: 'c-groups', role: 'cell', 'data-label': LABEL.groups }, groupChips(a.group_ids, byId)),
        h('div', { class: 'c-cap', role: 'cell', 'data-label': LABEL.cap }, capacity(a.capacity)),
        h('div', { class: 'c-sched', role: 'cell', 'data-label': LABEL.sched }, onOff(Boolean(a.schedulable))),
      ),
    );
    more.addEventListener('click', () => {
      const now = !opened.has(a.id);
      if (now) opened.add(a.id); else opened.delete(a.id);
      row.classList.toggle('open', now);
      more.setAttribute('aria-expanded', String(now));
    });
    return row;
  }

  function headRow(showGroups) {
    // The header row is rebuilt with the list; the eye in it replaces the one of the previous row.
    eyes.clear();
    if (barEye) eyes.add(barEye);
    const headEye = isAdmin ? eyeButton('eye-head', 'reveal-head') : null;
    if (headEye) eyes.add(headEye);
    return h('div', { class: 'acct-head', role: 'row' },
      COLUMNS.filter(([key]) => showGroups || key !== 'groups').map(([key, text]) => h('span', { role: 'columnheader', class: `c-${key}` }, text, key === 'name' && headEye)));
  }

  function emptyState(title, text, action) {
    return h('div', { class: 'card empty' }, h('div', { class: 'empty-title', text: title }), text && h('div', { text }), action && h('div', { class: 'empty-action' }, action));
  }

  function skeleton() {
    mount(tiles, [['账号', ''], ['正常', 'good'], ['受限', 'warn'], ['异常', 'crit']].map(([label, kind]) => tile(label, kind, null)));
    const cell = (cls, ...blocks) => h('div', { class: cls }, blocks.map((b) => h('span', { class: `skel ${b}` })));
    mount(list, h('div', { class: 'card table', 'aria-busy': 'true', 'aria-label': '加载中…' },
      headRow(false),
      [0, 1, 2, 3, 4].map(() => h('div', { class: 'acct skeleton' },
        cell('c-name', 'skel-name', 'skel-sub'),
        cell('c-status', 'skel-pill'),
        h('div', { class: 'c-usage' }, h('div', { class: 'meters' }, [0, 1, 2].map(() => h('div', { class: 'meter' }, h('span', { class: 'skel skel-label' }), h('span', { class: 'skel skel-bar' }))))),
        h('div', { class: 'acct-extra' }, cell('c-plat', 'skel-s', 'skel-xs'), cell('c-cap', 'skel-s'), cell('c-sched', 'skel-xs')),
      )),
    ));
  }

  /** Draws everything below the title from the last answer, the pending list and the filter. */
  function draw() {
    if (!data || !alive) return;
    // The rows are built anew each time: a button that has the keyboard focus gets it back afterwards.
    const focused = list.contains(document.activeElement) || pendingBox.contains(document.activeElement) ? document.activeElement.dataset.act || '' : null;
    const { accounts, groups } = data;
    const byId = new Map(groups.map((g) => [g.id, g.name]));
    const showGroups = groups.length > 1;
    if (filter.group !== null && !byId.has(filter.group)) { filter.group = null; writeFilter(filter); } // a group that is not there (any more)

    const scoped = accounts.filter(inGroup);
    const count = (bucket) => scoped.filter((a) => statusBucket(a.status) === bucket).length;
    mount(tiles, tile('账号', '', scoped.length), tile('正常', 'good', count('ok')), tile('受限', 'warn', count('limited')), tile('异常', 'crit', count('bad')));

    pending = pending.filter((f) => !f.deadline || f.deadline > Date.now()); // a pending row leaves when its link runs out
    pendingBox.hidden = pending.length === 0;
    mount(pendingBox, h('h2', { class: 'card-title', text: '待授权' }), h('ul', { class: 'pending-list' }, pending.map(pendingRow)));

    filters.hidden = accounts.length === 0;
    groupItems = [{ value: '', text: '全部', count: accounts.length }, ...groups.map((g) => ({ value: String(g.id), text: g.name, count: accounts.filter((a) => (a.group_ids || []).includes(g.id)).length }))];
    const groupBox = groupSeg.el.parentNode;
    groupBox.hidden = !showGroups;
    // up to four groups: segments; five or more: the dropdown; exactly four: segments, but the dropdown on a phone
    groupBox.classList.toggle('many', groups.length >= 5);
    groupBox.classList.toggle('some', groups.length === 4);
    groupSeg.update(groupItems, filter.group === null ? '' : String(filter.group));
    groupText.textContent = `分组：${filter.group === null ? '全部' : byId.get(filter.group)}`;
    statusSeg.update(BUCKETS.map(([value, text]) => ({ value, text })), filter.status);
    const rows = scoped.filter(matches);
    total.textContent = `共 ${rows.length} 个`;
    clearBtn.hidden = !active();
    filters.classList.toggle('active', active());

    if (!accounts.length) {
      mount(list, isAdmin
        ? emptyState('网关里还没有账号', canAdd ? '可以点「添加账号」授权添加第一个。' : '')
        : emptyState('管理员还没有给你分配账号', canAdd ? '分配后会显示在这里；你也可以自己添加。' : '分配后会显示在这里，页面每 30 秒自动刷新。',
          canAdd && h('button', { type: 'button', class: 'btn btn-primary', text: '添加账号', dataset: { act: 'add' }, onclick: () => openDialog() })));
    } else if (!rows.length) {
      mount(list, emptyState('没有符合条件的账号', '', h('button', { type: 'button', class: 'btn', text: '清除筛选', onclick: () => clearFilter(true) })));
    } else {
      mount(list, h('div', { class: `card table${showGroups ? ' with-groups' : ''}`, role: 'table', 'aria-label': `共 ${rows.length} 个账号` },
        headRow(showGroups),
        rows.map((a) => accountRow(a, byId, showGroups)),
      ));
    }
    if (focused !== null) actButton(focused).focus();
  }

  /* ---------- loading ---------- */

  let inflight = null;
  function load(opts) {
    if (!alive) return Promise.resolve();
    if (inflight) return inflight; // a manual tap during an automatic refresh waits for that same request
    inflight = doLoad(opts).finally(() => { inflight = null; });
    return inflight;
  }
  // A list request that was already on its way when the account was added cannot contain it:
  // let that one end, then ask once more, so the new row shows without waiting for the next refresh.
  const reloadAfterAdd = () => { const again = () => load(); (inflight || Promise.resolve()).then(again, again); };

  async function doLoad({ manual = false } = {}) {
    clearTimeout(pollTimer); // any request replaces a follow-up that was still waiting
    if (manual) polls = 0;
    const asked = reveal;
    try {
      const [res] = await Promise.all([Api.accounts(asked), loadPending()]);
      if (!alive) return;
      // The eye was pressed while this was on its way: these rows are masked the other way. Pressing
      // it has already queued the request that will be shown.
      if (asked !== reveal) return;
      const accounts = Array.isArray(res.accounts) ? res.accounts : [];
      const groups = (Array.isArray(res.groups) ? res.groups : []).filter((g) => g && Number.isSafeInteger(g.id) && typeof g.name === 'string');
      lastFetch = Date.now();
      failStreak = 0;
      // The count starts over when the refresh is done or has at least produced a newer list;
      // while neither happens (gateway down), the follow-ups stop after MAX_POLLS.
      if (res.refreshing !== true || res.updated_at !== snapshotAt) polls = 0;
      snapshotAt = res.updated_at;
      const again = res.refreshing === true && polls < MAX_POLLS;
      // "加载中…" only before usage has arrived for the first time: accounts that simply have no
      // usage would otherwise flip to it during every background refresh.
      data = { accounts, groups, usagePending: again && !res.usage_updated_at, revealed: asked };
      draw();
      setUpdated(toMs(res.updated_at) || lastFetch, false);
      setUsageNote(accounts, res.usage_updated_at);
      updating.hidden = !again;
      if (again) {
        polls += 1;
        pollTimer = setTimeout(() => load(), POLL_MS);
      }
    } catch (err) {
      if (!alive || err.status === 401 || asked !== reveal) return;
      lastFetch = Date.now(); // wait a full interval before the next automatic try
      failStreak += 1;
      updating.hidden = true;
      if (!data) {
        // Nothing to show at all: say why and offer to try again.
        filters.hidden = true;
        mount(tiles);
        mount(list, h('div', { class: 'card empty', role: 'alert' },
          h('div', { class: 'empty-title', text: '账号列表加载失败' }),
          h('div', { text: err.message }),
          h('div', { class: 'empty-action' }, h('button', { type: 'button', class: 'btn btn-primary', text: '重试', onclick: (e) => withBusy(e.currentTarget, () => load({ manual: true }), '加载中...') })),
        ));
      } else if (updated.dataset.since) {
        setUpdated(Number(updated.dataset.since), true); // what is on screen stays; the title row says how old it is
      }
      // Announce manual failures always, automatic ones once per failure streak.
      if (data && (manual || failStreak === 1)) toast(`刷新账号列表失败：${err.message}`, 'error');
    }
  }

  refreshBtn.addEventListener('click', () => withBusy(refreshBtn, () => load({ manual: true })));

  function tick() {
    if (pending.some((f) => f.deadline && f.deadline <= Date.now())) draw();
    if (!document.hidden && Date.now() - lastFetch >= REFRESH_MS) load();
  }
  function onVisibility() {
    if (!document.hidden) tick();
  }
  timer = setInterval(tick, 1000);
  document.addEventListener('visibilitychange', onVisibility);

  skeleton();
  withBusy(refreshBtn, () => load());

  return () => {
    alive = false;
    clearInterval(timer);
    clearTimeout(pollTimer);
    sizer.disconnect();
    container.style.removeProperty('--filters-h');
    document.removeEventListener('visibilitychange', onVisibility);
    groupMenu.close();
    dialogs.forEach((d) => { if (d.open) d.close(); }); // the add-account dialog closes itself when the page is left
  };
}
