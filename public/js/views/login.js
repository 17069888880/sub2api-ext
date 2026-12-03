import { Api } from '../api.js';
import { h, mount, toast, withBusy } from '../dom.js';

export function renderLogin(container, ctx) {
  let needTotp = false;

  const errorBox = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const email = h('input', { class: 'input', id: 'login-email', type: 'email', name: 'email', autocomplete: 'username', placeholder: '请输入邮箱', required: true, inputmode: 'email' });
  const password = h('input', { class: 'input', id: 'login-password', type: 'password', name: 'password', autocomplete: 'current-password', placeholder: '请输入密码', required: true });
  const totp = h('input', { class: 'input totp-input', id: 'login-totp', type: 'text', name: 'totp', autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: '6', pattern: '[0-9]{6}', placeholder: '000000' });
  const credFields = h('div', {},
    h('div', { class: 'field' }, h('label', { for: 'login-email', text: '邮箱' }), email),
    h('div', { class: 'field' }, h('label', { for: 'login-password', text: '密码' }), password),
  );
  const totpField = h('div', { class: 'field', hidden: true },
    h('label', { for: 'login-totp', text: '两步验证码' }),
    totp,
    h('span', { class: 'hint', text: '请输入身份验证器应用中的 6 位验证码。' }),
  );
  const submit = h('button', { type: 'submit', class: 'btn btn-primary', text: '登录' });
  const back = h('button', { type: 'button', class: 'link-btn', text: '返回修改邮箱或密码', hidden: true });
  const sub = h('p', { class: 'sub', text: '使用网关的邮箱和密码登录' });

  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  }

  function setTotpMode(on) {
    needTotp = on;
    credFields.hidden = on;
    totpField.hidden = !on;
    back.hidden = !on;
    sub.textContent = on ? `${email.value.trim()} 已开启两步验证` : '使用网关的邮箱和密码登录';
    totp.value = '';
    (on ? totp : password).focus();
  }

  back.addEventListener('click', () => { showError(''); setTotpMode(false); });
  totp.addEventListener('input', () => { totp.value = totp.value.replace(/\D/g, '').slice(0, 6); });

  const form = h('form', { novalidate: true }, errorBox, credFields, totpField, submit, back);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    showError('');
    const em = email.value.trim();
    const pw = password.value;
    email.removeAttribute('aria-invalid');
    password.removeAttribute('aria-invalid');
    totp.removeAttribute('aria-invalid');
    if (!em) { email.setAttribute('aria-invalid', 'true'); email.focus(); return showError('请输入邮箱'); }
    if (!/^[^\s@]+@[^\s@]+$/.test(em)) { email.setAttribute('aria-invalid', 'true'); email.focus(); return showError('请输入有效的邮箱地址'); }
    if (!pw) { password.setAttribute('aria-invalid', 'true'); password.focus(); return showError('请输入密码'); }
    if (needTotp && !/^\d{6}$/.test(totp.value)) { totp.setAttribute('aria-invalid', 'true'); totp.focus(); return showError('请输入有效的 6 位验证码'); }

    withBusy(submit, async () => {
      try {
        const { user } = await Api.login(em, pw, needTotp ? totp.value : undefined);
        toast('登录成功！欢迎回来。', 'success');
        ctx.onLogin(user);
      } catch (err) {
        if (err.status === 428 && err.body && err.body.need_totp) {
          if (needTotp) {
            // Code was sent but the gateway asks again: the code was wrong or expired.
            totp.value = '';
            totp.setAttribute('aria-invalid', 'true');
            totp.focus();
            showError(err.message || '验证码不正确，请重新输入。');
            toast(`登录失败：${err.message || '验证码不正确，请重新输入。'}`, 'error');
          } else {
            setTotpMode(true);
            toast('请输入两步验证码以完成登录。', 'info');
          }
          return;
        }
        if (err.status === 401 && needTotp) {
          // Wrong code or credentials: let the user retry the code first.
          totp.value = '';
          totp.focus();
        }
        showError(err.message);
        toast(`登录失败：${err.message}`, 'error');
      }
    }, '登录中...');
  });

  mount(container, h('div', { class: 'login-wrap' },
    h('div', { class: 'card login-card' },
      h('h1', { text: '欢迎回来' }),
      sub,
      form,
    ),
  ));
  email.focus();
}
