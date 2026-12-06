import { Api } from '../api.js';
import { h, mount, toast, withBusy } from '../dom.js';
import { loadTurnstile } from '../turnstile.js';

export function renderLogin(container, ctx) {
  let alive = true;
  let needTotp = false;
  // Captcha state: 'loading' (config/script), 'off' (no site key), 'on' (widget rendered), 'failed' (could not load)
  let captcha = 'loading';
  let siteKey = null;
  let widgetId = null;
  let token = null;
  let busy = false;

  const errorBox = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const email = h('input', { class: 'input', id: 'login-email', type: 'email', name: 'email', autocomplete: 'username', placeholder: '请输入邮箱', required: true, inputmode: 'email' });
  const password = h('input', { class: 'input', id: 'login-password', type: 'password', name: 'password', autocomplete: 'current-password', placeholder: '请输入密码', required: true });
  const totp = h('input', { class: 'input totp-input', id: 'login-totp', type: 'text', name: 'totp', autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: '6', pattern: '[0-9]{6}', placeholder: '000000' });

  const widgetBox = h('div', { class: 'captcha-widget' });
  const captchaMsg = h('span', { class: 'captcha-msg', role: 'status' });
  const captchaRetry = h('button', { type: 'button', class: 'btn btn-sm', text: '重试', hidden: true });
  const captchaStatus = h('div', { class: 'captcha-status', hidden: true }, captchaMsg, captchaRetry);
  const captchaField = h('div', { class: 'field captcha-field', hidden: true }, widgetBox, captchaStatus);

  const credFields = h('div', {},
    h('div', { class: 'field' }, h('label', { for: 'login-email', text: '邮箱' }), email),
    h('div', { class: 'field' }, h('label', { for: 'login-password', text: '密码' }), password),
    captchaField,
  );
  const totpField = h('div', { class: 'field', hidden: true },
    h('label', { for: 'login-totp', text: '两步验证码' }),
    totp,
    h('span', { class: 'hint', text: '请输入身份验证器应用中的 6 位验证码。' }),
  );
  const submit = h('button', { type: 'submit', class: 'btn btn-primary', text: '登录', disabled: true });
  const back = h('button', { type: 'button', class: 'link-btn', text: '返回修改邮箱或密码', hidden: true });
  const sub = h('p', { class: 'sub', text: '使用网关的邮箱和密码登录' });

  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  }

  function captchaNote(msg, { retry = false, error = false } = {}) {
    captchaMsg.textContent = msg || '';
    captchaMsg.classList.toggle('error', error);
    captchaRetry.hidden = !retry;
    captchaStatus.hidden = !msg && !retry;
  }

  /** The submit button is usable only when the captcha (if any) has produced a token, or in the 2FA step. */
  function updateSubmit() {
    if (busy) return;
    const ready = needTotp || captcha === 'off' || (captcha === 'on' && !!token);
    submit.disabled = !ready;
    submit.title = ready ? '' : captcha === 'loading' ? '正在加载人机验证…' : '请先完成人机验证';
  }

  /** Tokens are single-use: get a fresh one after every attempt that used it. */
  function resetCaptcha() {
    token = null;
    if (captcha === 'on' && window.turnstile && widgetId !== null) {
      try { window.turnstile.reset(widgetId); } catch { /* widget gone; next render will recreate it */ }
    }
    updateSubmit();
  }

  async function setupCaptcha() {
    captcha = 'loading';
    captchaField.hidden = true;
    captchaNote('');
    updateSubmit();
    try {
      const cfg = await Api.loginConfig();
      if (!alive) return;
      siteKey = cfg && typeof cfg.turnstile_site_key === 'string' && cfg.turnstile_site_key ? cfg.turnstile_site_key : null;
    } catch (err) {
      if (!alive) return;
      captcha = 'failed';
      captchaField.hidden = false;
      captchaNote(`登录设置加载失败：${err.message}`, { retry: true, error: true });
      updateSubmit();
      return;
    }
    if (!siteKey) {
      captcha = 'off';
      updateSubmit();
      return;
    }
    captchaField.hidden = false;
    captchaNote('正在加载人机验证…');
    try {
      const ts = await loadTurnstile();
      if (!alive) return;
      if (widgetId !== null) { try { ts.remove(widgetId); } catch { /* already removed */ } }
      token = null;
      widgetId = ts.render(widgetBox, {
        sitekey: siteKey,
        theme: 'auto',
        language: 'zh-cn',
        action: 'login',
        'refresh-expired': 'auto',
        callback: (t) => { token = t; captchaNote(''); updateSubmit(); },
        'expired-callback': () => {
          token = null;
          captchaNote('人机验证已过期，正在重新验证…', { retry: true });
          updateSubmit();
        },
        'timeout-callback': () => {
          token = null;
          captchaNote('人机验证超时，请点重试。', { retry: true, error: true });
          updateSubmit();
        },
        'error-callback': () => {
          token = null;
          captchaNote('人机验证没有通过，请点重试；如果一直失败，请检查网络或换个浏览器。', { retry: true, error: true });
          updateSubmit();
          return true; // handled: do not let the widget throw
        },
      });
      captcha = 'on';
      captchaNote('');
      updateSubmit();
    } catch {
      if (!alive) return;
      captcha = 'failed';
      captchaNote('人机验证加载失败，请检查网络后重试。', { retry: true, error: true });
      updateSubmit();
    }
  }

  captchaRetry.addEventListener('click', () => {
    if (captcha === 'on') { captchaNote(''); resetCaptcha(); }
    else setupCaptcha();
  });

  function setTotpMode(on) {
    needTotp = on;
    credFields.hidden = on;
    totpField.hidden = !on;
    back.hidden = !on;
    sub.textContent = on ? `${email.value.trim()} 已开启两步验证` : '使用网关的邮箱和密码登录';
    totp.value = '';
    updateSubmit();
    (on ? totp : password).focus();
  }

  back.addEventListener('click', () => { showError(''); setTotpMode(false); resetCaptcha(); });
  totp.addEventListener('input', () => { totp.value = totp.value.replace(/\D/g, '').slice(0, 6); });

  const form = h('form', { novalidate: true }, errorBox, credFields, totpField, submit, back);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    showError('');
    const em = email.value.trim();
    const pw = password.value;
    email.removeAttribute('aria-invalid');
    password.removeAttribute('aria-invalid');
    totp.removeAttribute('aria-invalid');
    if (!needTotp) {
      if (!em) { email.setAttribute('aria-invalid', 'true'); email.focus(); return showError('请输入邮箱'); }
      if (!/^[^\s@]+@[^\s@]+$/.test(em)) { email.setAttribute('aria-invalid', 'true'); email.focus(); return showError('请输入有效的邮箱地址'); }
      if (!pw) { password.setAttribute('aria-invalid', 'true'); password.focus(); return showError('请输入密码'); }
      if (captcha === 'on' && !token) return showError('请先完成人机验证');
    } else if (!/^\d{6}$/.test(totp.value)) {
      totp.setAttribute('aria-invalid', 'true'); totp.focus(); return showError('请输入有效的 6 位验证码');
    }

    // The 2FA step is tied to a server cookie: only the code is required (email/password are sent too; harmless).
    const body = needTotp
      ? { email: em, password: pw, totp_code: totp.value }
      : { email: em, password: pw, ...(captcha === 'on' ? { turnstile_token: token } : {}) };
    const usedToken = !needTotp && captcha === 'on';

    busy = true;
    withBusy(submit, async () => {
      try {
        const { user } = await Api.login(body);
        toast('登录成功！欢迎回来。', 'success');
        await ctx.onLogin(user); // also reads what this user may do, before the first page is drawn
      } catch (err) {
        const b = err.body || {};
        if (err.status === 428 && b.need_totp) {
          if (needTotp) {
            totp.value = '';
            totp.setAttribute('aria-invalid', 'true');
            totp.focus();
            showError(err.message || '验证码不正确，请重新输入。');
            toast(`登录失败：${err.message || '验证码不正确，请重新输入。'}`, 'error');
          } else {
            if (usedToken) resetCaptcha(); // token consumed; a fresh one is ready if the user goes back
            setTotpMode(true);
            toast('请输入两步验证码以完成登录。', 'info');
          }
          return;
        }
        if (b.need_captcha) {
          // Captcha rejected (or the 2FA step expired and the server wants a fresh check): back to step one.
          if (needTotp) setTotpMode(false);
          resetCaptcha();
          showError(err.message || '人机验证没有通过，请重新验证后再登录。');
          toast(`登录失败：${err.message || '人机验证没有通过，请重新验证后再登录。'}`, 'error');
          return;
        }
        if (usedToken) resetCaptcha();
        if (err.status === 401 && needTotp) { totp.value = ''; totp.focus(); }
        showError(err.message);
        toast(`登录失败：${err.message}`, 'error');
      }
    }, '登录中...').finally(() => { busy = false; updateSubmit(); });
  });

  mount(container, h('div', { class: 'login-wrap' },
    h('div', { class: 'card login-card' },
      h('h1', { text: '欢迎回来' }),
      sub,
      form,
    ),
  ));
  email.focus();
  setupCaptcha();

  return () => {
    alive = false;
    if (widgetId !== null && window.turnstile) { try { window.turnstile.remove(widgetId); } catch { /* ignore */ } }
  };
}
