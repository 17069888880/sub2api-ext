// Thin client for the /api/* contract (see CONTRACT.md).
import { progressStart, progressEnd } from './dom.js';

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body || {};
  }
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

function fallbackMessage(status) {
  if (status === 401) return '登录已过期，请重新登录。';
  if (status === 403) return '你没有权限进行此操作。';
  if (status === 404) return '要操作的内容不存在，可能已被删除。';
  if (status === 409) return '内容已存在，请检查后重试。';
  if (status === 429) return '操作太频繁，请稍后再试。';
  if (status >= 500) return '服务暂时不可用，请稍后重试。';
  return '操作失败，请重试。';
}

/**
 * Call an API endpoint. Throws ApiError with a plain-language message.
 * opts.auth401 = false: do not treat 401 as "session expired" (used by login and the initial /api/me).
 */
export async function api(method, path, body, opts = {}) {
  progressStart();
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    progressEnd();
    throw new ApiError('网络连接失败，请检查网络后重试。', 0);
  }
  let data = null;
  try {
    const text = await res.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  } finally {
    progressEnd();
  }
  if (!res.ok) {
    const msg = data && typeof data.error === 'string' && data.error.trim() ? data.error.trim() : fallbackMessage(res.status);
    const err = new ApiError(msg, res.status, data);
    if (res.status === 401 && opts.auth401 !== false) onUnauthorized(err);
    throw err;
  }
  if (data === null || typeof data !== 'object') throw new ApiError('服务返回了无法识别的内容，请稍后重试。', res.status);
  return data;
}

export const Api = {
  loginConfig: () => api('GET', '/api/login-config', undefined, { auth401: false }),
  /** body: { email, password, turnstile_token? } for the first step, or { totp_code, ... } for the 2FA step. */
  login: (body) => api('POST', '/api/login', body, { auth401: false }),
  logout: () => api('POST', '/api/logout'),
  me: () => api('GET', '/api/me', undefined, { auth401: false }),
  /** reveal: ask for names and emails in full. Only an admin gets them; the page sends it for no one else. */
  accounts: (reveal = false) => api('GET', reveal ? '/api/accounts?reveal=1' : '/api/accounts'),
  members: () => api('GET', '/api/admin/members'),
  createMember: (email, note) => api('POST', '/api/admin/members', { email, note }),
  updateMember: (id, patch) => api('PUT', `/api/admin/members/${encodeURIComponent(id)}`, patch),
  deleteMember: (id) => api('DELETE', `/api/admin/members/${encodeURIComponent(id)}`),
  assignAccounts: (id, account_ids) => api('PUT', `/api/admin/members/${encodeURIComponent(id)}/accounts`, { account_ids }),
  adminAccounts: () => api('GET', '/api/admin/accounts'),
  /** body: { proxy: string | null }, plus template_account_id from an admin. Answers { flow_id, auth_url, expires_at (ms) }. */
  oauthStart: (body = {}) => api('POST', '/api/oauth/anthropic/start', body),
  /** body: { flow_id, code, name? }. Answers { account: { id, name, email } }, masked like every member row. */
  oauthFinish: (body) => api('POST', '/api/oauth/anthropic/finish', body),
  /** This user's started authorizations that can still be finished: { flows: [{ flow_id, auth_url, expires_at (ms), created_at, proxy: label | null }] }. */
  oauthPending: () => api('GET', '/api/oauth/anthropic/pending'),
  oauthCancel: (flow_id) => api('POST', '/api/oauth/anthropic/cancel', { flow_id }),
  /** proxy: protocol://[user[:password]@]host:port. Answers { ok, latency_ms?, ip?, country?, region?, city?, reason? }. */
  oauthProxyTest: (proxy) => api('POST', '/api/oauth/anthropic/proxy-test', { proxy }),
  /** What a new account would take from this template: { id, name, suitable, reason?, groups, priority, rate_multiplier, load_factor, settings }. */
  templateSummary: (id) => api('GET', `/api/admin/oauth/template/${encodeURIComponent(id)}`),
};
