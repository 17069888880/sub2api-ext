// Shared display helpers for account data (labels follow the gateway's zh UI wording).
import { h, toMs, liveText } from './dom.js';

export const STATUS_LABELS = {
  active: '正常',
  error: '错误',
  rate_limited: '限流中',
  overloaded: '过载中',
  paused: '暂停',
  temp_unschedulable: '临时不可调度',
  disabled: '停用',
};

const TIMED = new Set(['rate_limited', 'overloaded', 'temp_unschedulable']);

const PLATFORM_LABELS = { anthropic: 'Anthropic', claude: 'Claude', openai: 'OpenAI', gemini: 'Gemini', antigravity: 'Antigravity', grok: 'Grok', xai: 'xAI' };
const TYPE_LABELS = { oauth: 'OAuth', apikey: 'API Key', 'api_key': 'API Key', 'setup-token': 'Setup Token', setup_token: 'Setup Token', upstream: '上游' };

export function platformLabel(p) {
  if (!p) return '—';
  return PLATFORM_LABELS[String(p).toLowerCase()] || String(p);
}
export function typeLabel(t) {
  if (!t) return '';
  return TYPE_LABELS[String(t).toLowerCase()] || String(t);
}
export function platformType(a) {
  const t = typeLabel(a.type);
  return t ? `${platformLabel(a.platform)} / ${t}` : platformLabel(a.platform);
}

/** Accounts a newly added account can copy its settings from ("参照账号"): Anthropic OAuth accounts only. */
export function templateCandidates(accounts) {
  return (Array.isArray(accounts) ? accounts : [])
    .filter((a) => a && a.platform === 'anthropic' && a.type === 'oauth')
    .map((a) => ({ ...a, id: Number(a.id) }));
}
export function templateLabel(a) {
  return `${a.name || '—'} · ${a.email || '无邮箱'}`;
}

/* ---------- status ---------- */

// How a status is shown (the colour of its dot) and which of the three filter buckets it counts in.
const STATUS_KIND = { active: 'good', error: 'crit', rate_limited: 'warn', overloaded: 'warn', temp_unschedulable: 'warn', paused: 'off', disabled: 'off' };
const STATUS_BUCKET = { active: 'ok', rate_limited: 'limited', overloaded: 'limited', temp_unschedulable: 'limited', error: 'bad', disabled: 'bad', paused: 'bad' };

/** 'ok' (正常) | 'limited' (受限) | 'bad' (异常): the bucket of the overview tiles and the status filter. */
export const statusBucket = (status) => STATUS_BUCKET[status] || 'bad';

/** A pill with a coloured dot and the word; the colour never stands alone. */
export function badge(text, kind = 'off') {
  return h('span', { class: `badge k-${kind}`, text });
}

export const statusPill = (status) => badge(STATUS_LABELS[status] || '未知', STATUS_KIND[status] || 'off');

/** The status as a badge and, while it is a timed one, how long until it ends ("限流中 · 12 分钟后恢复"). */
export function statusBadge(status, until) {
  const wrap = h('span', { class: 'status' }, statusPill(status));
  const ms = toMs(until);
  if (TIMED.has(status) && ms) {
    const el = h('span', { class: 'status-until mono', dataset: { until: String(ms), fmt: 'recover' } });
    el.title = `恢复时间：${new Date(ms).toLocaleString('zh-CN')}`;
    liveText(el);
    wrap.appendChild(el);
  }
  return wrap;
}

/** Scheduling is shown, not changed, here: a dot and a word, nothing that looks pressable. */
export function onOff(on) {
  return h('span', { class: `onoff ${on ? 'on' : 'off'}` },
    h('span', { class: 'dot', 'aria-hidden': 'true' }),
    h('span', { text: on ? '开启' : '关闭' }),
    h('span', { class: 'sr-only', text: on ? '（调度已开启）' : '（调度已关闭）' }),
  );
}

/** The groups an account is in, as quiet chips. byId: Map of the names the server gave; an id without a name shows as a number. */
export function groupChips(ids, byId) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return h('span', { class: 'quiet', text: '—' });
  return h('span', { class: 'chips' }, list.map((id) => h('span', { class: 'chip', text: byId.get(id) || `#${id}` })));
}

/* ---------- level meters ----------
 * One vocabulary for "how full": a row of small segments like the level meter on a piece of equipment.
 * The whole bar takes one colour by severity; unlit segments keep that hue, faint. */

const SEGMENTS = 20;
const severity = (pct) => (pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : 'norm');

function segments(total, lit, cls) {
  const bar = h('span', { class: `lvl ${cls}` });
  for (let i = 0; i < total; i += 1) bar.appendChild(h('i', { class: i < lit ? 'on' : '' }));
  return bar;
}

const WINDOWS = [
  ['five_hour', '5 小时'],
  ['seven_day', '7 天'],
  ['seven_day_sonnet', '7 天 Sonnet'],
  ['seven_day_fable', '7 天 Fable'],
  ['thirty_day', '30 天'],
];

function meterLine(label, w) {
  const known = w.utilization !== null && w.utilization !== undefined && Number.isFinite(Number(w.utilization));
  const u = known ? Math.max(0, Number(w.utilization)) : 0;
  const pct = Math.round(u);
  // utilization / 5 rounded: at least one segment once anything is used, all of them from 100 up
  const lit = !known || u <= 0 ? 0 : pct >= 100 ? SEGMENTS : Math.max(1, Math.round(u / 5));
  const resetMs = toMs(w.resets_at);
  let reset = null;
  if (resetMs) {
    reset = h('span', { class: 'meter-reset mono', dataset: { until: String(resetMs), fmt: 'reset' } });
    reset.title = `重置时间：${new Date(resetMs).toLocaleString('zh-CN')}`;
    liveText(reset);
  }
  const bar = segments(SEGMENTS, lit, known ? `k-${severity(pct)}` : 'unknown');
  // Everything the line shows, in words: nothing depends on seeing the bar or its colour.
  const words = `${label}窗口${known ? `已用 ${pct}%` : '用量未知'}${reset ? `，${reset.textContent}` : ''}`;
  if (known) Object.entries({ role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.min(100, pct)), 'aria-valuetext': `${pct}%`, 'aria-label': words }).forEach(([k, v]) => bar.setAttribute(k, v));
  else { bar.setAttribute('role', 'img'); bar.setAttribute('aria-label', words); }
  return h('div', { class: 'meter' },
    h('span', { class: 'meter-label', text: label }),
    bar,
    h('span', { class: 'meter-fig mono', text: known ? `${pct}%` : '—' }),
    h('span', { class: 'meter-flag' }, known && pct >= 90 && h('span', { class: 'flag', text: '将满' })),
    reset || h('span', { class: 'meter-reset' }),
  );
}

/**
 * The usage of one account as a meter list: one line per window that exists.
 * pending: usage is still on its way from the gateway for the first time, so "none" would be premature.
 */
export function usageMeters(usage, pending = false) {
  if (!usage || typeof usage !== 'object') {
    if (!pending) return h('span', { class: 'quiet', text: '暂无用量' });
    return h('div', { class: 'meters', role: 'img', 'aria-label': '用量加载中…' },
      [0, 1].map(() => h('div', { class: 'meter' }, h('span', { class: 'skel skel-label' }), h('span', { class: 'skel skel-bar' }))));
  }
  const lines = WINDOWS.filter(([key]) => usage[key]).map(([key, label]) => meterLine(label, usage[key]));
  if (!lines.length) return h('span', { class: 'quiet', text: '暂无用量' });
  return h('div', { class: 'meters' }, lines);
}

/** In-flight requests against the concurrency limit: one segment per slot up to ten, a thin bar beyond that. */
export function capacity(cap) {
  const max = cap && Number.isFinite(cap.max) && cap.max > 0 ? cap.max : null;
  const cur = cap && cap.current !== null && cap.current !== undefined && Number.isFinite(Number(cap.current)) ? Number(cap.current) : null;
  let gauge;
  if (max !== null && max <= 10) {
    gauge = segments(max, cur === null ? 0 : Math.min(cur, max), cur === null ? 'sm unknown' : 'sm k-norm');
  } else {
    const fill = h('span');
    fill.style.width = `${max && cur !== null ? Math.min(100, (cur / max) * 100) : 0}%`;
    gauge = h('span', { class: 'thin' }, fill);
  }
  const words = cur === null ? `并发上限 ${max === null ? '未知' : max}，当前并发暂不可用` : `当前并发 ${cur}，上限 ${max === null ? '未知' : max}`;
  if (cur !== null && max !== null) Object.entries({ role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(max), 'aria-valuenow': String(Math.min(cur, max)), 'aria-label': words }).forEach(([k, v]) => gauge.setAttribute(k, v));
  else { gauge.setAttribute('role', 'img'); gauge.setAttribute('aria-label', words); }
  return h('span', { class: 'cap', title: words },
    gauge,
    h('span', { class: 'cap-fig mono', 'aria-hidden': 'true', text: `${cur === null ? '–' : cur} / ${max === null ? '–' : max}` }),
  );
}
