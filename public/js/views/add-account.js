import { Api } from '../api.js';
import { h, mount, toast, withBusy, toMs, liveText } from '../dom.js';
import { templateCandidates, templateLabel } from '../format.js';
import { PROTOCOLS, parseProxy, proxyProblem, buildProxy, describeProxyTest } from '../proxy.js';
import { templateSummaryBox } from '../template-summary.js';

// A remaining time outside (0, 1 h] means this device's clock is off: no countdown then, the server decides.
const MAX_PLAUSIBLE_TTL_MS = 60 * 60_000;
const LIST_NOT_READY = '参照账号列表还没有加载出来，请稍候；如果加载失败，请先点「重试」。';

/**
 * Whether a failed finish used the link up, so a new one is needed. The server says so with
 * flow_ended: true; answers without that field (older server) are judged by their wording, which
 * asks to "重新生成授权链接" in exactly those cases.
 */
function flowEnded(err) {
  const flag = err.body ? err.body.flow_ended : undefined;
  return typeof flag === 'boolean' ? flag : /重新生成|生成新的/.test(err.message);
}

/**
 * A started authorization as the server describes it (the answer of start, or a row of the pending
 * list): { id, url, deadline, proxy }, or null when it cannot be used. deadline is when the link runs
 * out by this device's clock, null when that cannot be told; proxy is the label of the pending list.
 */
export function readFlow(row) {
  const id = row && typeof row.flow_id === 'string' ? row.flow_id : '';
  let url = null;
  try { url = new URL(row.auth_url); } catch { url = null; }
  if (!id || !url || url.protocol !== 'https:') return null;
  const expires = toMs(row.expires_at);
  const left = expires === null ? NaN : expires - Date.now();
  return {
    id,
    url: url.href,
    deadline: left > 0 && left <= MAX_PLAUSIBLE_TTL_MS ? expires : null,
    proxy: typeof row.proxy === 'string' && row.proxy ? row.proxy : null,
  };
}

/**
 * Opens the "add a Claude account" dialog: generate an authorization link, sign in on Claude's page,
 * paste the code back. user is ctx.user.
 * resume: a flow from readFlow() that was started earlier; the dialog then opens at step 2 for it.
 * onAdded(account) runs after the account was created; onClosed(added) whenever the dialog is closed.
 * The proxy, the link and the code are kept in this dialog's memory only (never in web storage) and dropped on close.
 */
export function openAddAccountDialog(user, { resume = null, onAdded = () => {}, onClosed = () => {} } = {}) {
  const isAdmin = user.role === 'admin';
  let step = 1;
  let busy = false;
  let added = false;
  let blank = Boolean(resume); // opened on a pending flow: nothing has been entered on step 1 yet
  let flow = null; // { id, url, deadline: ms | null, sent: the code went to the server at least once }
  let expiryTimer = null;
  let templates = null; // admin only; null while loading or after a failed load
  let templateLoads = 0; // only the latest load of the list may fill the select
  let chosen = ''; // admin only: the template picked in the select, kept when the list is read again
  let testing = false; // a proxy test is running
  let testRun = 0; // a test result only counts for the proxy parts as they were when the test started
  let pasted = ''; // the text the proxy parts were last filled from
  let proxyError = false; // the message on screen is about the proxy as entered

  const errorBox = h('div', { class: 'form-error', role: 'alert', hidden: true });

  /* ---------- step 1: what will happen, the template (admins), the proxy ---------- */
  const templateSel = h('select', { class: 'input', id: 'oauth-template', 'aria-describedby': 'oauth-template-hint oauth-template-sum', disabled: true },
    h('option', { value: '', text: '加载中...' }));
  // Under the select: what the chosen account contributes. Until one is chosen, a line that says how it works.
  const templateHint = h('span', { class: 'hint', id: 'oauth-template-hint', text: '新账号的分组等设置会照抄这个账号；代理和并发不照抄，在下面单独填写。' });
  const templateSum = templateSummaryBox();
  templateSum.el.id = 'oauth-template-sum';
  function showTemplate() {
    templateHint.hidden = Boolean(chosen);
    templateSum.show(chosen ? Number(chosen) : null);
  }
  // Admins only: the concurrency of the new account is its own number, not the template's.
  const concIn = h('input', { class: 'input conc-input', id: 'oauth-concurrency', type: 'number', min: '1', max: '100', step: '1', inputmode: 'numeric', autocomplete: 'off', value: '4', 'aria-describedby': 'oauth-concurrency-hint' });
  const templateState = h('div', { class: 'hint error', role: 'status' });
  // The proxy is never copied from the template: whoever adds the account enters one, or says "none".
  const proxyOn = h('input', { type: 'radio', class: 'seg-input', name: 'oauth-proxy-mode', id: 'oauth-proxy-on', value: 'on', checked: true });
  const proxyOff = h('input', { type: 'radio', class: 'seg-input', name: 'oauth-proxy-mode', id: 'oauth-proxy-off', value: 'off', 'aria-describedby': 'oauth-proxy-off-note' });
  // One box to paste into; what is recognised lands in the fields below it, and the fields are what gets sent.
  const plain = { autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' };
  const pasteIn = h('textarea', {
    class: 'input', id: 'oauth-proxy-paste', name: 'oauth-proxy-paste', rows: '2', maxlength: '2048', ...plain,
    placeholder: '把代理粘贴到这里，会自动拆开。例如 socks5://用户名:密码@主机:端口，或 主机:端口:用户名:密码',
    'aria-label': '粘贴代理', 'aria-describedby': 'oauth-proxy-note',
  });
  const pasteNote = h('div', { class: 'hint paste-note', id: 'oauth-proxy-note', role: 'status' });
  const protoSel = h('select', { class: 'input', id: 'oauth-proxy-protocol' }, PROTOCOLS.map((p) => h('option', { value: p, text: p })));
  const hostIn = h('input', { class: 'input', id: 'oauth-proxy-host', type: 'text', name: 'oauth-proxy-host', maxlength: '255', placeholder: '域名或 IP', ...plain });
  const portIn = h('input', { class: 'input', id: 'oauth-proxy-port', type: 'text', name: 'oauth-proxy-port', maxlength: '5', inputmode: 'numeric', placeholder: '1080', ...plain });
  const userIn = h('input', { class: 'input', id: 'oauth-proxy-user', type: 'text', name: 'oauth-proxy-user', maxlength: '256', placeholder: '没有就留空', ...plain });
  // Plain text on purpose: the point of showing the parts is to check them.
  const passIn = h('input', { class: 'input', id: 'oauth-proxy-pass', type: 'text', name: 'oauth-proxy-pass', maxlength: '256', placeholder: '没有就留空', ...plain });
  const proxyFields = [protoSel, hostIn, portIn, userIn, passIn];
  const part = (cls, input, label) => h('div', { class: `field ${cls}` }, h('label', { for: input.id, text: label }), input);
  const testBtn = h('button', { type: 'button', class: 'btn btn-sm', text: '测试代理' });
  const testResult = h('span', { class: 'proxy-result', role: 'status' });
  const proxyBox = h('div', {},
    pasteIn,
    pasteNote,
    h('div', { class: 'proxy-parts a' }, part('p-protocol', protoSel, '协议'), part('', hostIn, '主机'), part('', portIn, '端口')),
    h('div', { class: 'proxy-parts b' }, part('', userIn, '用户名'), part('', passIn, '密码')),
    h('div', { class: 'proxy-test' }, testBtn, testResult),
    h('div', { class: 'hint', text: '这个账号以后的请求都走这个代理。生成授权链接前会先测试它能不能用。' }),
  );
  const proxyOffNote = h('div', { class: 'caution', id: 'oauth-proxy-off-note', hidden: true, text: '不使用代理时，这个账号的请求会从平台服务器直接发出。' });
  const step1 = h('div', {},
    // The three steps are named at the top of the dialog; this says in one breath what each one asks of the person.
    h('p', { class: 'lead', id: 'add-acct-steps', text: '先在这里生成授权链接，再用要添加的 Claude 账号登录并同意授权，最后把页面显示的授权码粘贴回来。' }),
    isAdmin && h('div', { class: 'field' },
      h('label', { for: 'oauth-template', text: '参照账号' }),
      templateSel,
      templateHint,
      templateSum.el,
      templateState,
    ),
    isAdmin && h('div', { class: 'field' },
      h('label', { for: 'oauth-concurrency', text: '并发' }),
      concIn,
      h('span', { class: 'hint', id: 'oauth-concurrency-hint', text: '新账号同时处理的请求数上限，1 到 100。' }),
    ),
    h('fieldset', { class: 'choice' },
      h('legend', { text: '代理' }),
      h('div', { class: 'seg' },
        h('label', { class: 'seg-item' }, proxyOn, h('span', { class: 'seg-text', text: '使用代理' })),
        h('label', { class: 'seg-item' }, proxyOff, h('span', { class: 'seg-text', text: '不使用代理' })),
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
    h('div', { class: 'hint step-note', text: '不小心关掉或刷新了页面也没关系：在账号列表的「待授权」里可以继续。' }),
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
  // 1 2 3 at the top: where this is in the whole job. The second screen covers 2 and 3; it moves on to 3 once a code is in.
  const stepItems = ['生成链接', '登录授权', '粘贴授权码'].map((text, i) => h('li', {}, h('span', { class: 'step-n', 'aria-hidden': 'true', text: String(i + 1) }), h('span', { text })));
  const stepper = h('ol', { class: 'stepper', 'aria-label': '步骤' }, stepItems);
  const progress = h('div', { class: 'busy-note', role: 'status' });
  const cancelBtn = h('button', { type: 'button', class: 'btn', text: '取消' });
  const genBtn = h('button', { type: 'submit', class: 'btn btn-primary', text: '生成授权链接', 'aria-describedby': 'add-acct-steps' });
  const finishBtn = h('button', { type: 'button', class: 'btn btn-primary', text: '完成添加', hidden: true });
  const form = h('form', { novalidate: true },
    // Messages sit right above the buttons so they are in view on a phone after tapping one of them.
    h('div', { class: 'dlg-body' }, h('h2', { id: 'add-acct-title', text: '添加账号' }), stepper, step1, step2, errorBox, progress),
    h('div', { class: 'dlg-foot' }, cancelBtn, genBtn, finishBtn),
  );
  const dlg = h('dialog', { class: 'add-acct', 'aria-labelledby': 'add-acct-title' }, form);

  /** about: 'proxy' for a message that is about the proxy as entered; it goes away as soon as the proxy is changed. */
  function showError(msg, about = '') {
    errorBox.textContent = msg || '';
    errorBox.hidden = !msg;
    proxyError = Boolean(msg) && about === 'proxy';
    if (msg) errorBox.scrollIntoView({ block: 'nearest' });
  }

  function markStep() {
    const at = step === 1 ? 0 : codeIn.value.trim() ? 2 : 1;
    stepItems.forEach((li, i) => {
      li.classList.toggle('done', i < at);
      if (i === at) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
  }

  function showStep(n) {
    step = n;
    if (n === 1) blank = false;
    step1.hidden = n !== 1;
    step2.hidden = n !== 2;
    genBtn.hidden = n !== 1;
    finishBtn.hidden = n !== 2;
    // Only the visible button submits the form, so Enter in a field always means the current step.
    genBtn.type = n === 1 ? 'submit' : 'button';
    finishBtn.type = n === 2 ? 'submit' : 'button';
    markStep();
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
    markStep();
  }

  /** Shows step 2's link for a flow from readFlow(): one just started, or one picked up from the pending list. */
  function useFlow(f) {
    clearFlow();
    flow = { id: f.id, url: f.url, deadline: f.deadline, sent: false };
    openLink.href = flow.url;
    if (flow.deadline) {
      // Kept current by the page's one-second ticker (dom.js); not a live region, so it is not read out every second.
      const leftEl = h('span', { class: 'mono', dataset: { until: String(flow.deadline), fmt: 'left' } });
      liveText(leftEl);
      mount(validity, '链接将在 ', leftEl, '后失效。');
      expiryTimer = setTimeout(onExpired, Math.max(0, flow.deadline - Date.now()));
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
    if (busy || testing) return;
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
      const conc = concIn.value.trim();
      if (!/^\d+$/.test(conc) || Number(conc) < 1 || Number(conc) > 100) {
        concIn.setAttribute('aria-invalid', 'true');
        if (step === 1) concIn.focus();
        return showError('并发需要是 1 到 100 之间的整数');
      }
      body.concurrency = Number(conc);
    }
    // The server wants the key from admins and members alike: a proxy string, or null for an explicit "none".
    if (proxyOn.checked) {
      const entered = readProxy();
      if (entered.bad) {
        if (step === 1) pointAt(entered);
        return showError(entered.bad.message, 'proxy');
      }
      body.proxy = entered.proxy;
    } else {
      body.proxy = null;
    }
    const focusNext = await run(btn, async () => {
      try {
        const start = readFlow(await Api.oauthStart(body));
        if (!start) {
          showError('服务返回的授权链接无法使用，请稍后重试；如果一直这样，请联系管理员。');
          return btn;
        }
        useFlow(start);
        showStep(2);
        return openLink;
      } catch (err) {
        if (err.status === 401) { close(); return null; } // session expired: the API handler already went to login
        // A failed regeneration keeps the link that is still on screen. A 400 with a proxy sent is
        // about that proxy (its form, an internal address, or the server's own test of it).
        showError(err.message, err.status === 400 && body.proxy ? 'proxy' : '');
        // For an admin a 409 means the chosen template cannot be used (any more): offer the list as it is now.
        if (isAdmin && step === 1 && err.status === 409) loadTemplates();
        // Anything else (a proxy that failed the server's own test included) leaves all entries as they are.
        return btn;
      }
    }, body.proxy ? '正在测试代理并生成链接...' : '生成中...'); // with a proxy the server tests it first: most of the wait
    if (focusNext && dlg.open) focusNext.focus();
  }

  /* ---------- the proxy as entered ---------- */

  /** The fields as one proxy string, or what is wrong with them: { proxy } | { bad: { field, message } }. */
  function readProxy() {
    const f = { protocol: protoSel.value, host: hostIn.value.trim(), port: portIn.value.trim(), username: userIn.value.trim(), password: passIn.value.trim() };
    const bad = proxyProblem(f);
    return bad ? { bad } : { proxy: buildProxy(f) };
  }

  /** Marks and focuses the field a problem is about (the paste box when nothing has been entered at all). */
  function pointAt({ bad }) {
    const el = { host: hostIn, port: portIn, protocol: protoSel }[bad.field] || (pasteIn.value.trim() ? hostIn : pasteIn);
    if (el !== pasteIn) el.setAttribute('aria-invalid', 'true');
    el.focus();
  }

  function setNote(el, text, kind = '') {
    if (el.textContent !== text) el.textContent = text; // unchanged text is not announced again
    el.classList.toggle('ok', kind === 'ok');
    el.classList.toggle('bad', kind === 'bad');
  }

  /** Any change to the parts: the last test, and a message about the proxy as it was, no longer say anything about them. */
  function partsChanged() {
    testRun += 1;
    setNote(testResult, '');
    proxyFields.forEach((el) => el.removeAttribute('aria-invalid'));
    if (proxyError) showError('');
  }

  pasteIn.addEventListener('input', (e) => {
    const text = pasteIn.value.trim();
    // Pasting always fills the parts again, the same text included; typing only when it changes the text.
    if (text === pasted && e.inputType !== 'insertFromPaste' && e.inputType !== 'insertFromDrop') return;
    pasted = text;
    if (!text) {
      // An emptied box starts over: without this the next paste that names no protocol would inherit the last one's.
      if (protoSel.value !== PROTOCOLS[0]) { protoSel.value = PROTOCOLS[0]; partsChanged(); }
      return setNote(pasteNote, '');
    }
    const p = parseProxy(text);
    if (!p) return setNote(pasteNote, '没认出来，请直接在下面填写', 'bad');
    if (p.protocol) protoSel.value = p.protocol;
    hostIn.value = p.host;
    portIn.value = p.port;
    userIn.value = p.username;
    passIn.value = p.password;
    partsChanged();
    return setNote(pasteNote, p.protocol ? '已识别' : `${p.scheme ? `不支持 ${p.scheme} 协议` : '没写协议'}，按 ${protoSel.value} 处理，不对请在下面改`, 'ok');
  });
  // Editing a part by hand wins over what was pasted; the line about the paste would no longer be true.
  const partEdited = () => { partsChanged(); setNote(pasteNote, ''); };
  proxyFields.forEach((el) => el.addEventListener(el === protoSel ? 'change' : 'input', partEdited));

  testBtn.addEventListener('click', async () => {
    if (busy || testing) return;
    const entered = readProxy();
    if (entered.bad) {
      pointAt(entered);
      return setNote(testResult, entered.bad.message, 'bad');
    }
    const mine = (testRun += 1);
    const current = () => mine === testRun && dlg.open;
    testing = true;
    genBtn.disabled = true; // the server tests again when the link is made; one at a time
    setNote(testResult, '正在测试，可能要等十几秒…');
    try {
      await withBusy(testBtn, async () => {
        try {
          const res = await Api.oauthProxyTest(entered.proxy);
          if (current()) setNote(testResult, describeProxyTest(res), res && res.ok === true ? 'ok' : 'bad');
        } catch (err) {
          if (err.status === 401) return close();
          if (current()) setNote(testResult, `没能完成测试：${err.message}`, 'bad');
        }
        return undefined;
      }, '测试中...');
    } finally {
      testing = false;
      genBtn.disabled = false;
    }
    return undefined;
  });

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
      added = true;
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
  regenBtn.addEventListener('click', () => {
    if (busy) return;
    if (blank) {
      // Picked up from the "待授权" list: this dialog has no template or proxy yet, so a new link starts at step 1.
      backToStart('要生成新的链接，请先把上面的内容填好。');
      firstToFill().focus();
      return;
    }
    generate(regenBtn);
  });
  codeIn.addEventListener('input', () => { codeIn.removeAttribute('aria-invalid'); markStep(); });
  templateSel.addEventListener('change', () => { chosen = templateSel.value; templateSel.removeAttribute('aria-invalid'); showTemplate(); });
  concIn.addEventListener('input', () => concIn.removeAttribute('aria-invalid'));
  // What was entered stays in the (hidden) fields, so switching back to "使用代理" brings it back.
  const syncProxy = () => {
    proxyBox.hidden = !proxyOn.checked;
    proxyOffNote.hidden = proxyOn.checked;
    if (proxyError) showError('');
  };
  proxyOn.addEventListener('change', syncProxy);
  proxyOff.addEventListener('change', syncProxy);

  /** Where the keyboard focus goes on step 1: the first thing still to fill in, else the generate button. */
  function firstToFill() {
    if (isAdmin && !chosen && !templateSel.disabled) return templateSel;
    if (proxyOn.checked && !hostIn.value.trim()) return pasteIn;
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
        showTemplate();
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
      showTemplate();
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
    testRun += 1; // a test still on its way has nothing to report to
    [pasteIn, hostIn, portIn, userIn, passIn].forEach((el) => { el.value = ''; }); // they carry a password: gone with the dialog
    window.removeEventListener('hashchange', close);
    dlg.remove();
    onClosed(added);
  });
  // Leaving the page (back button, session expiry) must not leave the dialog on top of another view.
  window.addEventListener('hashchange', close);

  markStep();
  document.body.appendChild(dlg);
  dlg.showModal();
  if (resume) {
    // Straight to the code: whoever comes back here usually has it already.
    useFlow(resume);
    showStep(2);
    codeIn.focus();
  } else if (isAdmin) loadTemplates({ opening: true });
  else firstToFill().focus();
  return dlg;
}
