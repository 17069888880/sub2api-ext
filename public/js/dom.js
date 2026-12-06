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

/* ---------- icons ----------
 * Drawn here as inline SVG (no asset files): 20 x 20, stroked in the current text colour. */

const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  refresh: ['M16.2 10a6.2 6.2 0 1 1-1.82-4.38', 'M16.4 3.4v3.3h-3.3'],
  more: ['M4.6 10h.01', 'M10 10h.01', 'M15.4 10h.01'],
  chevron: ['M5.5 8l4.5 4.5L14.5 8'],
  plus: ['M10 4.5v11', 'M4.5 10h11'],
  search: ['M8.8 14.1a5.3 5.3 0 1 0 0-10.6 5.3 5.3 0 0 0 0 10.6z', 'M12.8 12.8l3.7 3.7'],
  check: ['M4.8 10.5l3.4 3.4 7-7.7'],
  eye: ['M2.3 10S5.1 4.9 10 4.9 17.7 10 17.7 10 14.9 15.1 10 15.1 2.3 10 2.3 10z', 'M10 12.4a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8z'],
  // the same eye, struck through, with the part of the outline under the stroke left out
  'eye-off': ['M8.2 5.1A7.6 7.6 0 0 1 10 4.9c4.9 0 7.7 5.1 7.7 5.1a12.6 12.6 0 0 1-2 2.6', 'M12.9 14.4a6.7 6.7 0 0 1-2.9.7C5.1 15.1 2.3 10 2.3 10a12.5 12.5 0 0 1 3.4-3.7', 'M8.3 8.3a2.4 2.4 0 0 0 3.4 3.4', 'M3.4 3.4l13.2 13.2'],
};

export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  const attrs = { class: `icon icon-${name}`, viewBox: '0 0 20 20', width: '20', height: '20', fill: 'none', stroke: 'currentColor', 'stroke-width': name === 'more' ? '2.4' : '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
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

/**
 * Time left in words: "2 天 3 小时" / "3 小时 5 分" / "12 分钟" / "不到 1 分钟".
 * seconds: count the last ten minutes down to the second ("9 分 20 秒", "20 秒"), for a deadline someone is watching.
 */
export function formatDuration(ms, { seconds = false } = {}) {
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  const hh = Math.floor((s % 86400) / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (d > 0) return hh ? `${d} 天 ${hh} 小时` : `${d} 天`;
  if (hh > 0) return mm ? `${hh} 小时 ${mm} 分` : `${hh} 小时`;
  if (seconds && mm < 10) {
    if (!mm) return `${ss} 秒`;
    return ss ? `${mm} 分 ${ss} 秒` : `${mm} 分钟`;
  }
  return mm > 0 ? `${mm} 分钟` : '不到 1 分钟';
}

export function formatAgo(ms) {
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 60) return '刚刚';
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
 * are kept current by tickLive(), which runs every second. */

export function liveText(el) {
  let text;
  if (el.dataset.since) {
    text = `${el.dataset.prefix || ''}${formatAgo(Number(el.dataset.since))}`;
  } else {
    const left = Number(el.dataset.until) - Date.now();
    const fmt = el.dataset.fmt;
    if (fmt === 'reset') text = left > 0 ? `${formatDuration(left)}后重置` : '即将重置';
    else if (fmt === 'recover') text = left > 0 ? `${formatDuration(left)}后恢复` : '即将恢复';
    else text = left > 0 ? formatDuration(left, { seconds: true }) : '—';
  }
  if (el.textContent !== text) el.textContent = text; // most ticks change nothing: leave the node alone then
}

export function tickLive(root = document) {
  root.querySelectorAll('[data-until],[data-since]').forEach(liveText);
}

let liveTimer = null;
export function startLiveTicker() {
  if (liveTimer) return;
  liveTimer = setInterval(() => { if (!document.hidden) tickLive(); }, 1000);
}
