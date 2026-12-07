// What a new account takes from its template ("参照账号"), shown under the select that picks it:
// on the members page and in the admin's add-account dialog.
import { Api } from './api.js';
import { h, mount } from './dom.js';

// Copied setting keys in words. Two keys of one feature share a label and count once; a key that
// is not listed shows as it is.
const SETTING_LABELS = {
  enable_tls_fingerprint: 'TLS 指纹',
  tls_fingerprint_profile_id: 'TLS 指纹配置',
  session_id_masking_enabled: '会话 ID 伪装',
  base_rpm: 'RPM 限制',
  rpm_strategy: 'RPM 策略',
  rpm_sticky_buffer: 'RPM 粘性缓冲',
  user_msg_queue_mode: '用户消息排队',
  window_cost_limit: '窗口费用上限',
  window_cost_sticky_reserve: '窗口费用预留',
  max_sessions: '会话数上限',
  session_idle_timeout_minutes: '会话空闲超时',
  cache_ttl_override_enabled: '缓存 TTL 覆盖',
  cache_ttl_override_target: '缓存 TTL 目标',
  custom_base_url_enabled: '自定义接入地址',
  custom_base_url: '自定义接入地址',
  model_mapping: '模型映射',
  intercept_warmup_requests: '拦截预热请求',
  temp_unschedulable_enabled: '临时不可调度规则',
  temp_unschedulable_rules: '临时不可调度规则',
};

/** The settings a template has, as labels, each once. */
export function settingLabels(keys) {
  return [...new Set((Array.isArray(keys) ? keys : []).map((k) => SETTING_LABELS[k] || String(k)))];
}

// Read once per template for as long as the page is open (a reload asks again). Only good answers are kept.
const known = new Map(); // id -> summary
const asking = new Map(); // id -> the request under way

function read(id) {
  if (known.has(id)) return Promise.resolve(known.get(id));
  if (!asking.has(id)) {
    asking.set(id, Api.templateSummary(id)
      .then((s) => { known.set(id, s); return s; })
      .finally(() => asking.delete(id)));
  }
  return asking.get(id);
}

let serial = 0;

/**
 * The lines under a template select. show(id) fills them for that account, show(null) empties them:
 * a skeleton line while the summary is being read; then what is copied and what is not, or, for an
 * account that cannot be a template, why not; "重试" when it could not be read.
 */
export function templateSummaryBox() {
  const el = h('div', { class: 'tpl-sum', role: 'status' });
  let current = null;

  function draw(s) {
    if (s.suitable === false) {
      mount(el, h('div', { class: 'tpl-warn', text: s.reason || '这个账号不能作为参照账号。' }));
      return;
    }
    const groups = (Array.isArray(s.groups) ? s.groups : []).map((g) => g && g.name).filter(Boolean);
    const names = settingLabels(s.settings);
    const parts = [];
    if (groups.length) parts.push(`分组 ${groups.join('、')}`);
    if (Number.isFinite(s.priority)) parts.push(`优先级 ${s.priority}`);
    if (names.length) parts.push(`高级设置 ${names.length} 项`);
    // On demand: the settings by name, and the two plain numbers that are copied as well.
    const details = [...names];
    if (Number.isFinite(s.rate_multiplier)) details.push(`计费倍率 ${s.rate_multiplier}`);
    if (Number.isFinite(s.load_factor)) details.push(`负载系数 ${s.load_factor}`);
    const id = `tpl-more-${serial += 1}`;
    const more = h('div', { class: 'tpl-more', id, hidden: true, text: details.join('、') });
    const toggle = details.length ? h('button', { type: 'button', class: 'link-btn', 'aria-expanded': 'false', 'aria-controls': id, text: '查看' }) : null;
    if (toggle) {
      toggle.addEventListener('click', () => {
        more.hidden = !more.hidden;
        toggle.setAttribute('aria-expanded', String(!more.hidden));
        toggle.textContent = more.hidden ? '查看' : '收起';
      });
    }
    mount(el,
      h('div', {}, parts.length ? `照抄：${parts.join(' · ')}` : '照抄：没有可列出的设置', toggle && ' ', toggle),
      more,
      h('div', { text: '不照抄：代理（添加时填写）、并发（单独填写）' }),
    );
  }

  async function show(id, retried = false) {
    current = Number.isSafeInteger(id) && id > 0 ? id : null;
    if (current === null) { mount(el); return; }
    const asked = current;
    if (known.has(asked)) { draw(known.get(asked)); return; } // no flicker when the row is drawn again
    mount(el, h('span', { class: 'skel tpl-skel' }), h('span', { class: 'sr-only', text: '正在读取参照账号的设置…' }));
    try {
      const s = await read(asked);
      if (current === asked) draw(s);
    } catch (err) {
      if (current !== asked || err.status === 401) return;
      // An account that is not there needs another choice, not another try.
      if (err.status === 404) { mount(el, h('div', { class: 'tpl-warn', text: err.message })); return; }
      const retry = h('button', { type: 'button', class: 'link-btn', text: '重试', onclick: () => show(asked, true) });
      mount(el, h('div', { class: 'tpl-fail' }, '读取参照账号的设置失败 ', retry));
      if (retried) retry.focus(); // the "重试" that was pressed has just been replaced
    }
  }

  return { el, show };
}
