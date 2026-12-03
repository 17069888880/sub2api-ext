// Small DOM helpers. All text is inserted as text nodes / textContent, never as HTML.

/**
 * Create an element. attrs: class, text, dataset, on* handlers (functions), aria-* / other attributes.
 * children: strings (become text nodes), nodes, arrays, or null/false (skipped).
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'indeterminate') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function mount(el, ...children) {
  clear(el);
  append(el, children);
  return el;
}

/* ---------- toasts ---------- */

const toastBox = () => document.getElementById('toasts');

export function toast(message, type = 'info', ms) {
  const box = toastBox();
  if (!box) return;
  const timeout = ms ?? (type === 'error' ? 6000 : 3000);
  const item = h('div', { class: `toast ${type}`, role: type === 'error' ? 'alert' : 'status' },
    h('span', { class: 'toast-msg', text: message }),
  );
  const close = h('button', { type: 'button', class: 'toast-close', 'aria-label': '关闭', text: '×', onclick: () => item.remove() });
  item.appendChild(close);
  box.appendChild(item);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => item.remove(), timeout);
}

/* ---------- top progress bar (shown when a request runs longer than 300 ms) ---------- */

let inflight = 0;
let progressTimer = null;

export function progressStart() {
  inflight += 1;
  if (inflight === 1) {
    progressTimer = setTimeout(() => document.getElementById('progress')?.classList.add('on'), 300);
  }
}

export function progressEnd() {
  inflight = Math.max(0, inflight - 1);
  if (inflight === 0) {
    clearTimeout(progressTimer);
    document.getElementById('progress')?.classList.remove('on');
  }
}

/* ---------- busy buttons ---------- */

/** Mark a button busy (disabled + spinner + optional label) until the promise settles. */
export async function withBusy(btn, fn, busyLabel) {
  if (!btn) return fn();
  if (btn.disabled) return undefined;
  const label = btn.textContent;
  btn.disabled = true;
  btn.classList.add('busy');
  btn.setAttribute('aria-busy', 'true');
  if (busyLabel) btn.textContent = busyLabel;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.classList.remove('busy');
    btn.removeAttribute('aria-busy');
    if (busyLabel) btn.textContent = label;
  }
}

/* ---------- time formatting ---------- */

/** Parse an ISO string or a unix timestamp (seconds or milliseconds) to ms. */
export function toMs(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  if (/^\d+$/.test(String(v))) return toMs(Number(v));
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/** "2天 3小时" / "3小时 5分" / "5分 20秒" / "20秒" */
export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  const hh = Math.floor((s % 86400) / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (d > 0) return hh ? `${d}天 ${hh}小时` : `${d}天`;
  if (hh > 0) return mm ? `${hh}小时 ${mm}分` : `${hh}小时`;
  if (mm > 0) return mm >= 10 || !ss ? `${mm}分` : `${mm}分 ${ss}秒`;
  return `${ss}秒`;
}

export function formatAgo(ms) {
  const diff = Date.now() - ms;
  if (diff < 5000) return '刚刚';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  return `${Math.floor(hrs / 24)} 天前`;
}

export function formatDateTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ---------- live relative-time elements ----------
 * Elements with data-until (ms) and data-fmt ("left" | "reset" | "recover") or data-since (ms)
 * are re-rendered every second by tickLive(). */

export function liveText(el) {
  if (el.dataset.since) {
    el.textContent = `${el.dataset.prefix || ''}${formatAgo(Number(el.dataset.since))}`;
    return;
  }
  const until = Number(el.dataset.until);
  const left = until - Date.now();
  const fmt = el.dataset.fmt;
  if (fmt === 'reset') el.textContent = left > 0 ? `${formatDuration(left)}后重置` : '即将重置';
  else if (fmt === 'recover') el.textContent = left > 0 ? `预计 ${formatDuration(left)} 后恢复` : '即将恢复';
  else el.textContent = left > 0 ? formatDuration(left) : '—';
}

export function tickLive(root = document) {
  root.querySelectorAll('[data-until],[data-since]').forEach(liveText);
}

let liveTimer = null;
export function startLiveTicker() {
  if (liveTimer) return;
  liveTimer = setInterval(() => { if (!document.hidden) tickLive(); }, 1000);
}
