import { Api } from '../api.js';
import { h, mount, toast, withBusy, toMs, liveText } from '../dom.js';
import { templateCandidates, templateLabel } from '../format.js';

// A remaining time outside (0, 1 h] means this device's clock is off: no countdown then, the server decides.
const MAX_PLAUSIBLE_TTL_MS = 60 * 60_000;
const LIST_NOT_READY = '参照账号列表还没有加载出来，请稍候；如果加载失败，请先点「重试」。';
const PROXY_BAD = '代理格式不正确，请按「协议://用户名:密码@主机:端口」填写，协议支持 http、https、socks5、socks5h。';
// protocol://[user[:password]@]host:port. Loose on purpose (anything the server could accept
// passes): it only catches a wrong shape before a request is made; the server does the real check.
const PROXY_SHAPE = /^(?:https?|socks5h?):\/\/(?:\S*@)?(?:\[[0-9a-f:.%]+\]|[^\s:/?#@[\]]+):(\d{1,5})\/?$/i;

function proxyLooksRight(s) {
  const m = s.length <= 1024 ? PROXY_SHAPE.exec(s) : null;
  return !!m && Number(m[1]) >= 1 && Number(m[1]) <= 65535;
}

/**
 * Whether a failed finish used the link up, so a new one is needed. The server says so with
 * flow_ended: true; answers without that field (older server) are judged by their wording, which
 * asks to "重新生成授权链接" in exactly those cases.
 */
function flowEnded(err) {
  const flag = err.body ? err.body.flow_ended : undefined;
  return typeof flag === 'boolean' ? flag : /重新生成|生成新的/.test(err.message);
}

/** The parts of the start answer the dialog needs, or null when the answer cannot be used. */
function parseStart(res) {
  const id = res && typeof res.flow_id === 'string' ? res.flow_id : '';
  let url = null;
  try { url = new URL(res.auth_url); } catch { url = null; }
  if (!id || !url || url.protocol !== 'https:') return null;
  return { id, url: url.href, expires: toMs(res.expires_at) };
}

/**
 * Opens the "add a Claude account" dialog: generate an authorization link, sign in on Claude's page,
 * paste the code back. user is ctx.user; onAdded(account) runs after the account was created.
 * The proxy, the link and the code are kept in this dialog's memory only (never in web storage) and dropped on close.
 */
export function openAddAccountDialog(user, onAdded) {
  const isAdmin = user.role === 'admin';
  let step = 1;
  let busy = false;
  let flow = null; // { id, url, deadline: ms | null, sent: the code went to the server at least once }
  let expiryTimer = null;
  let templates = null; // admin only; null while loading or after a failed load
  let templateLoads = 0; // only the latest load of the list may fill the select
  let chosen = ''; // admin only: the template picked in the select, kept when the list is read again

  const errorBox = h('div', { class: 'form-error', role: 'alert', hidden: true });

  /* ---------- step 1: what will happen, the template (admins), the proxy ---------- */
  const templateSel = h('select', { class: 'input', id: 'oauth-template', 'aria-describedby': 'oauth-template-hint', disabled: true },
    h('option', { value: '', text: '加载中...' }));
  const templateState = h('div', { class: 'hint error', role: 'status' });
  // The proxy is never copied from the template: whoever adds the account enters one, or says "none".
  const proxyOn = h('input', { type: 'radio', name: 'oauth-proxy-mode', id: 'oauth-proxy-on', value: 'on', checked: true });
  const proxyOff = h('input', { type: 'radio', name: 'oauth-proxy-mode', id: 'oauth-proxy-off', value: 'off', 'aria-describedby': 'oauth-proxy-off-note' });
  const proxyIn = h('input', {
    class: 'input', id: 'oauth-proxy', type: 'text', name: 'oauth-proxy', maxlength: '1024', placeholder: 'socks5://用户名:密码@主机:端口',
    autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-label': '代理地址', 'aria-describedby': 'oauth-proxy-hint',
  });
  const proxyBox = h('div', { class: 'field' },
    proxyIn,
    h('span', { class: 'hint', id: 'oauth-proxy-hint', text: '这个账号以后的请求都走这个代理。支持 http、https、socks5、socks5h。' }),
  );
  const proxyOffNote = h('div', { class: 'caution', id: 'oauth-proxy-off-note', hidden: true, text: '不使用代理时，这个账号的请求会从平台服务器直接发出。' });
  const step1 = h('div', {},
    h('p', { class: 'lead', text: '添加一个 Claude 账号分三步：' }),
    h('ol', { class: 'steps', id: 'add-acct-steps' },
      h('li', { text: '填好下面的内容，点「生成授权链接」，然后打开授权页面。' }),
      h('li', { text: '用要添加的 Claude 账号登录并同意授权，页面会显示一串授权码。' }),
      h('li', { text: '把授权码粘贴回这里，点「完成添加」。' }),
    ),
    isAdmin && h('div', { class: 'field' },
      h('label', { for: 'oauth-template', text: '参照账号' }),
      templateSel,
      h('span', { class: 'hint', id: 'oauth-template-hint', text: '新账号的分组、并发等设置会照抄这个账号；代理不照抄，在下面单独填写。' }),
      templateState,
    ),
    h('fieldset', { class: 'choice' },
      h('legend', { text: '代理' }),
      h('div', { class: 'choice-opts' },
        h('label', { for: 'oauth-proxy-on' }, proxyOn, '使用代理'),
        h('label', { for: 'oauth-proxy-off' }, proxyOff, '不使用代理'),
      ),
      proxyBox,
      proxyOffNote,
    ),
  );

  /* ---------- step 2: open the link, paste the code ---------- */
  const openLink = h('a', { class: 'btn btn-primary', target: '_blank', rel: 'noopener noreferrer' },
    '打开授权页面', h('span', { class: 'sr-only', text: '（在新标签页打开）' }));
  const copyBtn = h('button', { type: 'button', class: 'btn', text: '复制链接' });
  const copyNote = h('span', { class: 'hint', role: 'status' });
  // Shown only when the browser refuses to copy: the link, selected, to copy by hand.
  const manualIn = h('input', { class: 'input', id: 'oauth-link', type: 'text', readonly: true });
  const manualField = h('div', { class: 'field', hidden: true }, h('label', { for: 'oauth-link', text: '授权链接' }), manualIn);
  const validity = h('span', {});
  const regenBtn = h('button', { type: 'button', class: 'link-btn', text: '重新生成链接' });
  const codeIn = h('input', {
    class: 'input', id: 'oauth-code', type: 'text', name: 'oauth-code', required: true, maxlength: '2048', placeholder: '粘贴授权码',
    autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-describedby': 'oauth-code-hint',
  });
  const nameIn = h('input', {
    class: 'input', id: 'oauth-name', type: 'text', name: 'oauth-name', maxlength: '64', placeholder: '可选',
    autocomplete: 'off', 'aria-describedby': 'oauth-name-hint',
  });
  const step2 = h('div', { hidden: true },
    h('p', { class: 'lead', text: '请打开授权页面，用要添加的 Claude 账号登录并同意授权。页面会显示一串授权码，把它复制下来，粘贴到下面。' }),
    h('div', { class: 'link-actions' }, openLink, copyBtn, copyNote),
    manualField,
    h('div', { class: 'link-valid' }, validity, regenBtn),
    h('div', { class: 'field' },
      h('label', { for: 'oauth-code', text: '授权码' }),
      codeIn,
      h('span', { class: 'hint', id: 'oauth-code-hint', text: '授权页面上显示的那一串字符，请完整粘贴。' }),
    ),
    h('div', { class: 'field' },
      h('label', { for: 'oauth-name', text: '账号名称（可选）' }),
      nameIn,
      h('span', { class: 'hint', id: 'oauth-name-hint', text: '不填的话，会用这个 Claude 账号的邮箱作为名称。' }),
    ),
  );

  /* ---------- frame ---------- */
  const progress = h('div', { class: 'busy-note', role: 'status' });
  const cancelBtn = h('button', { type: 'button', class: 'btn', text: '取消' });
  const genBtn = h('button', { type: 'submit', class: 'btn btn-primary', text: '生成授权链接', 'aria-describedby': 'add-acct-steps' });
  const finishBtn = h('button', { type: 'button', class: 'btn btn-primary', text: '完成添加', hidden: true });
  const form = h('form', { novalidate: true },
    // Messages sit right above the buttons so they are in view on a phone after tapping one of them.
    h('div', { class: 'dlg-body' }, h('h2', { id: 'add-acct-title', text: '添加账号' }), step1, step2, errorBox, progress),
    h('div', { class: 'dlg-foot' }, cancelBtn, genBtn, finishBtn),
  );
  const dlg = h('dialog', { class: 'add-acct', 'aria-labelledby': 'add-acct-title' }, form);

  function showError(msg) {
    errorBox.textContent = msg || '';
    errorBox.hidden = !msg;
    if (msg) errorBox.scrollIntoView({ block: 'nearest' });
  }

  function showStep(n) {
    step = n;
    step1.hidden = n !== 1;
    step2.hidden = n !== 2;
    genBtn.hidden = n !== 1;
    finishBtn.hidden = n !== 2;
    // Only the visible button submits the form, so Enter in a field always means the current step.
    genBtn.type = n === 1 ? 'submit' : 'button';
    finishBtn.type = n === 2 ? 'submit' : 'button';
  }

  /** Forget the current link and code (a new link is needed after this). */
  function clearFlow() {
    clearTimeout(expiryTimer);
    expiryTimer = null;
    flow = null;
    openLink.removeAttribute('href');
    manualIn.value = '';
    manualField.hidden = true;
    copyNote.textContent = '';
    codeIn.value = '';
    codeIn.removeAttribute('aria-invalid');
  }

  function useFlow(start) {
    clearFlow();
    const left = start.expires === null ? NaN : start.expires - Date.now();
    const deadline = left > 0 && left <= MAX_PLAUSIBLE_TTL_MS ? start.expires : null;
    flow = { id: start.id, url: start.url, deadline, sent: false };
    openLink.href = flow.url;
    if (deadline) {
      // Kept current by the page's one-second ticker (dom.js); not a live region, so it is not read out every second.
      const leftEl = h('span', { class: 'mono', dataset: { until: String(deadline), fmt: 'left' } });
      liveText(leftEl);
      mount(validity, '链接将在 ', leftEl, ' 后失效。');
      expiryTimer = setTimeout(onExpired, left);
    } else {
      mount(validity, '链接过一段时间会失效，失效后重新生成即可。');
    }
  }

  /** Back to step 1 with a message. An admin gets the template list read again: the one just used may be gone. */
  function backToStart(msg) {
    clearFlow();
    showStep(1);
    showError(msg);
    if (isAdmin) loadTemplates();
  }

  function onExpired() {
    if (!flow) return;
    if (flow.sent) {
      // The code is with the server (now, or in a request whose answer was lost or said "still
      // running"), so only the server knows how this link ended: the form stays for another submit.
      mount(validity, '链接已经过期。授权码已经提交过，可以再点一次「完成添加」查看结果。');
      return;
    }
    if (busy) { expiryTimer = setTimeout(onExpired, 1000); return; } // a regeneration is running: look again after it
    backToStart('授权链接已经过期，请重新生成一个。');
    genBtn.focus();
  }

  /** Runs one request: the pressed button shows progress, the dialog cannot be closed meanwhile. */
  async function run(btn, fn, busyLabel) {
    busy = true;
    cancelBtn.disabled = true;
    try {
      return await withBusy(btn, fn, busyLabel);
    } finally {
      busy = false;
      cancelBtn.disabled = false;
      progress.textContent = '';
    }
  }

  const close = () => { if (dlg.open) dlg.close(); };

  /* ---------- step 1 → 2 (also "重新生成链接" from step 2) ---------- */
  async function generate(btn) {
    if (busy) return;
    showError('');
    const body = {};
    if (isAdmin) {
      const id = Number(templateSel.value);
      if (!templateSel.value || !Number.isSafeInteger(id)) {
        if (templates === null) return showError(LIST_NOT_READY);
        if (!templates.length) return showError('网关里还没有可以参照的 Anthropic OAuth 账号，请先在网关后台添加一个。');
        templateSel.setAttribute('aria-invalid', 'true');
        templateSel.focus();
        return showError('请先选择参照账号');
      }
      body.template_account_id = id;
    }
    // The server wants the key from admins and members alike: a proxy string, or null for an explicit "none".
    if (proxyOn.checked) {
      const proxy = proxyIn.value.trim();
      if (!proxyLooksRight(proxy)) {
        proxyIn.setAttribute('aria-invalid', 'true');
        if (step === 1) proxyIn.focus();
        return showError(proxy ? PROXY_BAD : '请填写代理，或选择「不使用代理」。');
      }
      body.proxy = proxy;
    } else {
      body.proxy = null;
    }
    const focusNext = await run(btn, async () => {
      try {
        const start = parseStart(await Api.oauthStart(body));
        if (!start) {
          showError('服务返回的授权链接无法使用，请稍后重试；如果一直这样，请联系管理员。');
          return btn;
        }
        useFlow(start);
        showStep(2);
        return openLink;
      } catch (err) {
        if (err.status === 401) { close(); return null; } // session expired: the API handler already went to login
        // A failed regeneration keeps the link that is still on screen.
        showError(err.message);
        // For an admin a 409 means the chosen template cannot be used (any more): offer the list as it is now.
        if (isAdmin && step === 1 && err.status === 409) loadTemplates();
        // A 400 here is about what was entered, and with a proxy entered that is the proxy.
        if (err.status === 400 && step === 1 && proxyOn.checked) {
          proxyIn.setAttribute('aria-invalid', 'true');
          return proxyIn;
        }
        return btn;
      }
    }, '生成中...');
    if (focusNext && dlg.open) focusNext.focus();
  }

  /* ---------- step 2 → done ---------- */
  async function finish() {
    if (busy || !flow) return;
    showError('');
    codeIn.removeAttribute('aria-invalid');
    const code = codeIn.value.trim();
    if (!code) {
      codeIn.setAttribute('aria-invalid', 'true');
      codeIn.focus();
      return showError('请粘贴授权页面上显示的授权码');
    }
    // Once the code has been sent, a second submit always goes to the server: it answers with the
    // account when the first one did succeed, and says so when it is still running.
    if (!flow.sent && flow.deadline && Date.now() >= flow.deadline) return onExpired();
    const body = { flow_id: flow.id, code };
    const name = nameIn.value.trim();
    if (name) body.name = name;
    let account = null;
    const focusNext = await run(finishBtn, async () => {
      progress.textContent = '正在添加，一般几秒钟就好；网关繁忙时可能要等一分钟左右，请不要关闭页面。';
      flow.sent = true;
      try {
        const res = await Api.oauthFinish(body);
        account = (res && res.account) || {};
        return null;
      } catch (err) {
        if (err.status === 401) { close(); return null; }
        // Closed while the request was running (page left): the message has nowhere else to go.
        if (!dlg.open) { toast(`添加账号失败：${err.message}`, 'error'); return null; }
        if (flowEnded(err)) {
          backToStart(err.message);
          return genBtn;
        }
        // The link is still good (a field to correct, or the first submit is still running): stay here.
        showError(err.message);
        return finishBtn;
      }
    }, '添加中...');
    if (account) {
      const label = account.email || account.name;
      close();
      toast(label ? `已添加账号 ${label}。` : '账号已添加。', 'success');
      onAdded(account);
    } else if (focusNext && dlg.open) {
      focusNext.focus();
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (step === 1) generate(genBtn); else finish();
  });
  regenBtn.addEventListener('click', () => generate(regenBtn));
  codeIn.addEventListener('input', () => codeIn.removeAttribute('aria-invalid'));
  templateSel.addEventListener('change', () => { chosen = templateSel.value; templateSel.removeAttribute('aria-invalid'); });
  proxyIn.addEventListener('input', () => proxyIn.removeAttribute('aria-invalid'));
  // What was typed stays in the (hidden) field, so switching back to "使用代理" brings it back.
  const syncProxy = () => {
    proxyBox.hidden = !proxyOn.checked;
    proxyOffNote.hidden = proxyOn.checked;
    if (!proxyOn.checked) proxyIn.removeAttribute('aria-invalid');
  };
  proxyOn.addEventListener('change', syncProxy);
  proxyOff.addEventListener('change', syncProxy);

  /** Where the keyboard focus goes on step 1: the first thing still to fill in, else the generate button. */
  function firstToFill() {
    if (isAdmin && !chosen) return templateSel;
    if (proxyOn.checked && !proxyIn.value.trim()) return proxyIn;
    return genBtn;
  }

  copyBtn.addEventListener('click', async () => {
    if (!flow) return;
    const { url } = flow;
    copyNote.textContent = '';
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(url);
      if (flow && flow.url === url) copyNote.textContent = '链接已复制。';
    } catch {
      if (!flow || flow.url !== url) return;
      manualIn.value = url;
      manualField.hidden = false;
      copyNote.textContent = '没能自动复制，请手动复制下面的链接。';
      manualIn.focus();
      manualIn.select();
    }
  });

  /* ---------- admin: template list ----------
   * Read when the dialog opens and again each time it comes back to step 1, so an account that was
   * deleted or stopped being usable meanwhile is no longer offered. The choice already made is kept
   * when it is still in the list. opening: the first read, which also places the keyboard focus. */
  async function loadTemplates({ opening = false } = {}) {
    const retried = templateState.contains(document.activeElement);
    const moveFocus = opening || retried;
    const load = ++templateLoads;
    templates = null;
    templateSel.disabled = true;
    mount(templateSel, h('option', { value: '', text: '加载中...' }));
    mount(templateState);
    try {
      const data = await Api.adminAccounts();
      if (!dlg.open || load !== templateLoads) return;
      templates = templateCandidates(data.accounts);
      if (errorBox.textContent === LIST_NOT_READY) showError(''); // it is there now
      if (!templates.length) {
        chosen = '';
        mount(templateSel, h('option', { value: '', text: '没有可用的账号' }));
        mount(templateState, '网关里还没有可以参照的 Anthropic OAuth 账号，请先在网关后台添加一个。');
        if (retried) cancelBtn.focus();
        return;
      }
      const lost = chosen !== '' && !templates.some((a) => String(a.id) === chosen);
      if (lost) chosen = '';
      else if (chosen === '' && templates.length === 1) chosen = String(templates[0].id);
      mount(templateSel,
        h('option', { value: '', text: '请选择参照账号', disabled: true, selected: true }),
        templates.map((a) => h('option', { value: String(a.id), text: templateLabel(a) })),
      );
      if (chosen) templateSel.value = chosen;
      templateSel.disabled = false;
      if (lost) mount(templateState, '之前选的参照账号现在不能用了，请重新选择。');
      if (moveFocus && step === 1 && !busy) firstToFill().focus();
    } catch (err) {
      if (err.status === 401) { close(); return; }
      if (!dlg.open || load !== templateLoads) return;
      mount(templateSel, h('option', { value: '', text: '加载失败' }));
      const retryBtn = h('button', { type: 'button', class: 'link-btn', text: '重试', onclick: () => loadTemplates() });
      mount(templateState, `参照账号列表加载失败：${err.message} `, retryBtn);
      if (retried) retryBtn.focus(); // the button that was pressed has just been replaced
    }
  }

  /* ---------- open / close ---------- */
  cancelBtn.addEventListener('click', close);
  dlg.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
  dlg.addEventListener('close', () => {
    clearFlow();
    proxyIn.value = ''; // it carries a password: gone with the dialog
    window.removeEventListener('hashchange', close);
    dlg.remove();
  });
  // Leaving the page (back button, session expiry) must not leave the dialog on top of another view.
  window.addEventListener('hashchange', close);

  document.body.appendChild(dlg);
  dlg.showModal();
  if (isAdmin) loadTemplates({ opening: true }); else firstToFill().focus();
  return dlg;
}
