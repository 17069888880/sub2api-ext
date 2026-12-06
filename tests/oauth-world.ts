// What the OAuth tests share: a gateway with a template account and a member who may add
// accounts, the token answers the fake gateway gives, and the messages the Worker answers with.

import assert from 'node:assert/strict';
import { account, setup, type FakeGateway } from './helpers.ts';

export const HOUR = 3600_000;
export const FLOW_TTL = 25 * 60_000;
export const START = '/api/oauth/anthropic/start';
export const FINISH = '/api/oauth/anthropic/finish';
export const GW_LINK = '/api/v1/admin/accounts/generate-auth-url';
export const GW_EXCHANGE = '/api/v1/admin/accounts/exchange-code';
export const GW_ACCOUNTS = '/api/v1/admin/accounts'; // the create call (POST), and the pathname of the list (GET)
export const GW_TEMPLATE = '/api/v1/admin/accounts/10';
export const GW_PROXIES = '/api/v1/admin/proxies'; // creating a proxy (POST)
export const GW_PROXY_LIST = '/api/v1/admin/proxies/all';
export const MSG_PROXY_REQUIRED = '请填写代理，或选择不使用代理。（如果页面没有代理选项，请刷新页面）';
export const MSG_PROXY_FORMAT = '代理格式不正确，请按「协议://用户名:密码@主机:端口」填写，协议支持 http、https、socks5、socks5h。';
export const MSG_PROXY_INTERNAL = '代理地址不能是本机或内网地址。';
export const GW_DUP_LIST = '/api/v1/admin/accounts?platform=anthropic&page=1&page_size=100';
export const PENDING = '/api/oauth/anthropic/pending';
export const CANCEL = '/api/oauth/anthropic/cancel';
export const PROXY_TEST = '/api/oauth/anthropic/proxy-test';
export const gwProxyTest = (id: number) => `/api/v1/admin/proxies/${id}/test`; // the gateway's own test (POST)
export const gwProxy = (id: number) => `/api/v1/admin/proxies/${id}`; // deleting a proxy record (DELETE)
export const MSG_FLOW_OVER = '这个授权已经结束了。';
export const MSG_START_FAILED = '暂时无法生成授权链接，请稍后重试。';
export const MSG_TOO_MANY_TESTS = '测试代理的次数过多，请 1 小时后再试。';
export const msgProxyTestFailed = (reason: string) => `代理测试未通过：${reason}。请检查代理后再试。`;

export const MSG_REGENERATE = '授权链接已失效，请重新生成授权链接。';
export const MSG_BAD_CODE = '授权码无效或已过期，请重新生成授权链接。';
export const MSG_DUPLICATE = '这个 Claude 账号已经在平台里了，不能重复添加。';
export const MSG_NO_CHECK = '暂时无法核对这个账号是否已经添加过，请稍后重新生成授权链接再试。';
export const MSG_ACCOUNT_BUSY = '这个 Claude 账号正在添加中，请稍等一会儿再刷新列表查看。';
export const MSG_STILL_RUNNING = '上一次提交还在处理中，请稍等一会儿再刷新列表查看。';
export const MSG_CAP = '每个成员最多添加 50 个账号，如需更多请联系管理员。';
export const MSG_CREATE_FAILED = '添加账号失败，请重新生成授权链接后再试。';
export const MSG_TOO_MANY_STARTS = '生成授权链接的次数过多，请 1 小时后再试。';
export const MSG_MIXED_CHANNEL = '参照账号所在的分组混用了不同渠道的账号，需要管理员在网关后台确认后才能添加，请联系管理员。';
export const MSG_TEMPLATE_GONE_MEMBER = '参照账号已不可用，请联系管理员重新设置。';
export const MSG_TEMPLATE_GONE_ADMIN = '参照账号已不可用，请换一个参照账号。';
export const MSG_NO_GROUPS = '参照账号没有加入任何分组，添加的新账号将不会被调度，请换一个参照账号。';
export const MSG_SERVER_ERROR = '服务器错误，请稍后重试。';
// The notes of an account added through a flow.
export const notes = (email: string, flowId: string) => `由 ${email} 通过扩展后台授权添加（流程 ${flowId}）`;

export const SETTINGS_IN_EXTRA = {
  base_rpm: 30,
  rpm_strategy: 'sticky_exempt',
  rpm_sticky_buffer: 5,
  user_msg_queue_mode: 'serialize',
  enable_tls_fingerprint: true,
  tls_fingerprint_profile_id: 3,
  session_id_masking_enabled: true,
  window_cost_limit: 50,
  window_cost_sticky_reserve: 10,
  max_sessions: 4,
  session_idle_timeout_minutes: 5,
  cache_ttl_override_enabled: true,
  cache_ttl_override_target: '1h',
  custom_base_url_enabled: false,
  custom_base_url: '',
};
export const SETTINGS_IN_CREDENTIALS = {
  model_mapping: { 'claude-sonnet-4-5': 'claude-sonnet-4-5-20250929' },
  intercept_warmup_requests: true,
  temp_unschedulable_enabled: true,
  temp_unschedulable_rules: [{ error_code: 529, keywords: ['overloaded'], duration_minutes: 5 }],
};

// Account 10: a template with every copied setting, plus things that must stay behind.
export const template = () =>
  account(10, {
    name: 'template-main',
    notes: 'the template itself',
    proxy_id: 7,
    concurrency: 3,
    priority: 20,
    rate_multiplier: 1.5,
    load_factor: 4,
    group_ids: [2, 5],
    credentials: {
      ...SETTINGS_IN_CREDENTIALS,
      email: 'tpl@gmail.com',
      email_address: 'tpl@claude.test',
      account_uuid: 'uuid-template',
      org_uuid: 'org-template',
      expires_at: 1790000000,
    },
    extra: {
      ...SETTINGS_IN_EXTRA,
      email_address: 'tpl@claude.test',
      account_uuid: 'uuid-template',
      org_uuid: 'org-template',
      quota_used: 123.4,
      passive_usage_5h: { utilization: 3 },
    },
  });

export const tokens = (uuid: string | null, email: string | null, n = 1) => ({
  access_token: `at-SECRET-${n}`,
  token_type: 'Bearer',
  expires_in: 28800,
  expires_at: 1790003600,
  refresh_token: `rt-SECRET-${n}`,
  scope: 'user:inference user:profile',
  org_uuid: 'org-new',
  ...(uuid ? { account_uuid: uuid } : {}),
  ...(email ? { email_address: email } : {}),
});
export const CODE = 'code-SECRET-1#state-SECRET-1';
export const NEW_EMAIL = 'New.Person@claude.test';
export const NEW_NAME_MASKED = 'Ne' + '*'.repeat(NEW_EMAIL.length - 2); // an account named after NEW_EMAIL, as a member sees it

export function world(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup({ oauth: true, ...opts });
  t.gw.users = [
    { id: 1, email: 'boss@example.com', password: 'pw-admin', role: 'admin' },
    { id: 2, email: 'member@example.com', password: 'pw-member', role: 'user' },
    { id: 3, email: 'other@example.com', password: 'pw-other', role: 'user' },
  ];
  t.gw.accounts = [
    template(),
    account(11, { name: 'openai-key', platform: 'openai', type: 'apikey' }),
    account(12, { name: 'claude-key', type: 'apikey' }),
    account(13, { name: 'plain-template', group_ids: [9] }), // anthropic / oauth, one group, no proxy, no settings
  ];
  t.gw.oauthCodes = { [CODE]: tokens('uuid-new', NEW_EMAIL) };
  const rows = (q: string, ...params: (string | number)[]) => t.sql.prepare(q).all(...params).map((r) => ({ ...r })) as Record<string, any>[];
  return {
    ...t,
    rows,
    // What an admin does through PUT /api/admin/members/:id, written straight to the table.
    allow: (memberId: number, templateId: number | null = 10) =>
      t.sql.prepare('UPDATE members SET can_add_accounts = 1, add_template_account_id = ? WHERE id = ?').run(templateId, memberId),
    // A member who may add accounts, logged in.
    member: async (email = 'member@example.com', password = 'pw-member', templateId = 10, assigned: number[] = []) => {
      const id = t.addMember(email, assigned);
      t.sql.prepare('UPDATE members SET can_add_accounts = 1, add_template_account_id = ? WHERE id = ?').run(templateId, id);
      return { id, cookie: (await t.login(email, password)).cookie };
    },
    admin: async () => (await t.login('boss@example.com', 'pw-admin')).cookie,
    // Every start has to say which proxy the account gets. Tests that are not about the proxy say
    // "none" through this default; `proxy: undefined` leaves the key out (see oauth-proxy.test.ts).
    start: (cookie: string | undefined, body: Record<string, unknown> = {}) => t.call('POST', START, { cookie, body: { proxy: null, ...body } }),
    finish: (cookie: string | undefined, body: unknown) => t.call('POST', FINISH, { cookie, body }),
    pending: (cookie: string | undefined) => t.call('GET', PENDING, { cookie }),
    cancel: (cookie: string | undefined, flow_id: unknown) => t.call('POST', CANCEL, { cookie, body: { flow_id } }),
    proxyTest: (cookie: string | undefined, proxy: unknown) => t.call('POST', PROXY_TEST, { cookie, body: { proxy } }),
    flow: (id: string) => rows('SELECT * FROM oauth_flows WHERE id = ?', id)[0],
    audits: (action: string) => rows('SELECT actor_email, detail FROM audit_log WHERE action = ? ORDER BY id', action).map((r) => ({ actor: r.actor_email, ...JSON.parse(r.detail) })),
    gwCalls: (method: string, path: string) => t.gw.calls.filter((c) => c.method === method && c.path === path),
  };
}

// A slow gateway, staged: the calls `match` picks wait until open() is called. `waiting()` is
// how many of them have arrived and are being kept.
export function holdCalls(gw: FakeGateway, match: (path: string, method: string) => boolean) {
  let release!: () => void;
  const opened = new Promise<void>((r) => (release = r));
  let kept = 0;
  gw.hold = (path, method) => {
    if (!match(path, method)) return undefined;
    kept++;
    return opened;
  };
  return {
    waiting: () => kept,
    open: () => {
      gw.hold = null;
      release();
    },
  };
}

// Waits for something another request is about to do. Fails instead of hanging.
export async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// A request that must answer although some gateway calls never do. Fails instead of hanging.
export function within<T>(work: Promise<T>, what: string, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
