// Entry point: session state, hash router and header.
import { Api, setUnauthorizedHandler } from './api.js';
import { h, mount, toast, withBusy, startLiveTicker } from './dom.js';
import { renderLogin } from './views/login.js';
import { renderAccounts } from './views/accounts.js';
import { renderMembers } from './views/members.js';

const state = { user: null };
let cleanup = null;

const view = () => document.getElementById('view');

const ROUTES = {
  login: { render: renderLogin, title: '登录', public: true },
  accounts: { render: renderAccounts, title: '账号' },
  members: { render: renderMembers, title: '成员管理', admin: true },
};

function currentRoute() {
  const name = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0];
  return ROUTES[name] ? name : null;
}

export function go(name) {
  if (location.hash === `#/${name}`) route();
  else location.hash = `#/${name}`;
}

function setUser(user) {
  state.user = user;
  const header = document.getElementById('app-header');
  if (!user) {
    header.hidden = true;
    return;
  }
  header.hidden = false;
  document.getElementById('user-email').textContent = user.email;
  document.getElementById('user-email').title = user.email;
  const badge = document.getElementById('user-role');
  badge.textContent = user.role === 'admin' ? '管理员' : '成员';
  badge.classList.toggle('member', user.role !== 'admin');
  document.getElementById('nav-members').hidden = user.role !== 'admin';
}

/** The login answer has only email and role; /api/me also says whether this user may add accounts. */
async function withPermissions(user) {
  if (typeof user.can_add_accounts === 'boolean') return user;
  try {
    return (await Api.me()).user || user;
  } catch {
    return user; // signed in all the same; the "添加账号" button appears after a reload
  }
}

function route() {
  if (cleanup) { try { cleanup(); } catch { /* view teardown must not block navigation */ } cleanup = null; }
  let name = currentRoute();
  if (!state.user) {
    if (name !== 'login') { history.replaceState(null, '', '#/login'); name = 'login'; }
  } else if (!name || name === 'login') {
    history.replaceState(null, '', '#/accounts');
    name = 'accounts';
  } else if (ROUTES[name].admin && state.user.role !== 'admin') {
    toast('只有管理员可以查看成员管理。', 'error');
    history.replaceState(null, '', '#/accounts');
    name = 'accounts';
  }
  const r = ROUTES[name];
  document.title = `${r.title} · 账号管理`;
  document.querySelectorAll('.nav a').forEach((a) => {
    if (a.dataset.route === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const container = view();
  mount(container);
  const ctx = {
    user: state.user,
    onLogin: async (user) => { setUser(await withPermissions(user)); go('accounts'); },
  };
  cleanup = r.render(container, ctx) || null;
}

function sessionExpired() {
  if (!state.user) return;
  setUser(null);
  toast('登录已过期，请重新登录。', 'error');
  go('login');
}

async function boot() {
  setUnauthorizedHandler(sessionExpired);
  startLiveTicker();
  document.getElementById('logout-btn').addEventListener('click', (e) => {
    withBusy(e.currentTarget, async () => {
      try {
        await Api.logout();
        setUser(null);
        toast('已退出登录。', 'success');
        go('login');
      } catch (err) {
        if (err.status === 401) return; // already signed out; handler moved us to the login page
        toast(`退出登录失败：${err.message}`, 'error');
      }
    }, '退出中...');
  });
  window.addEventListener('hashchange', route);

  try {
    const { user } = await Api.me();
    setUser(user);
  } catch (err) {
    setUser(null);
    if (err.status !== 401) {
      if (err.status === 403) toast(err.message, 'error');
      else {
        // Could not tell whether we are signed in: show a retry instead of guessing.
        mount(view(), h('div', { class: 'card load-error' },
          h('p', { text: `无法连接服务：${err.message}` }),
          h('button', { type: 'button', class: 'btn btn-primary', text: '重试', onclick: () => location.reload() }),
        ));
        return;
      }
    }
  }
  route();
}

boot();
