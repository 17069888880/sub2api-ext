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

export function bar(pct, extraClass = '') {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const fill = h('span');
  fill.style.width = `${p}%`;
  const cls = p >= 90 ? 'bad' : p >= 70 ? 'warn' : '';
  return h('div', { class: `bar ${cls} ${extraClass}`.trim(), 'aria-hidden': 'true' }, fill);
}

export function statusBadge(status, until) {
  const label = STATUS_LABELS[status] || '未知';
  const wrap = h('div', {}, h('span', { class: `badge st-${STATUS_LABELS[status] ? status : 'disabled'}`, text: label }));
  const ms = toMs(until);
  if (TIMED.has(status) && ms) {
    const el = h('span', { class: 'status-until', dataset: { until: String(ms), fmt: 'recover' } });
    el.title = new Date(ms).toLocaleString('zh-CN');
    liveText(el);
    wrap.appendChild(el);
  }
  return wrap;
}

export function onOff(on) {
  return h('span', { class: `onoff ${on ? 'on' : 'off'}`, role: 'img', 'aria-label': on ? '调度已开启' : '调度已关闭', title: on ? '调度已开启' : '调度已关闭' },
    h('span', { class: 'dot', 'aria-hidden': 'true' }),
    h('span', { 'aria-hidden': 'true', text: on ? '开启' : '关闭' }),
  );
}

export function capacity(cap) {
  const max = cap && Number.isFinite(cap.max) ? cap.max : null;
  const cur = cap && cap.current !== null && cap.current !== undefined ? cap.current : null;
  const text = `${cur === null ? '–' : cur} / ${max === null ? '–' : max}`;
  const pct = cur !== null && max ? (cur / max) * 100 : 0;
  return h('div', { class: 'cap', title: cur === null ? '当前并发暂不可用' : `当前并发 ${cur}，上限 ${max}` },
    h('div', { class: 'cap-text', text }),
    bar(pct),
  );
}

const WINDOWS = [
  ['five_hour', '5h'],
  ['seven_day', '7d'],
  ['seven_day_sonnet', '7d Sonnet'],
  ['thirty_day', '30d'],
];

// pending: usage is still on its way from the gateway, so "no data" would be premature.
export function usageWindows(usage, pending = false) {
  if (!usage || typeof usage !== 'object') {
    return pending ? h('span', { class: 'muted', text: '加载中…' }) : h('span', { class: 'muted', text: '—', title: '暂无用量数据' });
  }
  const rows = [];
  for (const [key, label] of WINDOWS) {
    const w = usage[key];
    if (!w) continue;
    const known = w.utilization !== null && w.utilization !== undefined && Number.isFinite(Number(w.utilization));
    const pct = known ? Math.round(Number(w.utilization)) : null;
    const resetMs = toMs(w.resets_at);
    let reset;
    if (resetMs) {
      reset = h('span', { class: 'uw-reset', dataset: { until: String(resetMs), fmt: 'reset' } });
      reset.title = `重置时间：${new Date(resetMs).toLocaleString('zh-CN')}`;
      liveText(reset);
    } else {
      reset = h('span', { class: 'uw-reset', text: '' });
    }
    rows.push(h('div', { class: 'uw' },
      h('span', { class: 'uw-label', text: label }),
      known ? bar(pct) : h('span', { class: 'uw-unknown', text: '未知' }),
      h('span', { class: 'uw-pct', text: known ? `${pct}%` : '' }),
      reset,
    ));
  }
  if (!rows.length) return h('span', { class: 'muted', text: '—', title: '暂无用量数据' });
  return h('div', { class: 'usage' }, rows);
}
