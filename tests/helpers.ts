// Test doubles: a D1-compatible wrapper over node:sqlite and a scriptable fake gateway.

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp, type Env } from '../src/app.ts';
import type { FetchFn } from '../src/gateway.ts';

class FakeStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly params: SQLInputValue[] = [],
    private readonly trip: (sql: string) => void = () => {},
  ) {}
  bind(...params: unknown[]) {
    return new FakeStatement(this.db, this.sql, params as SQLInputValue[], this.trip);
  }
  async first<T>(col?: string): Promise<T | null> {
    this.trip(this.sql);
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T>() {
    this.trip(this.sql);
    return { results: this.db.prepare(this.sql).all(...this.params).map((r) => ({ ...r })) as T[], success: true, meta: {} };
  }
  async run() {
    this.trip(this.sql);
    const r = this.db.prepare(this.sql).run(...this.params);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  // Synchronous, so a batch runs as one uninterrupted transaction even with parallel requests.
  execSync() {
    this.trip(this.sql);
    const st = this.db.prepare(this.sql);
    if (st.columns().length) return { results: st.all(...this.params).map((r) => ({ ...r })), success: true, meta: {} };
    const r = st.run(...this.params);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

// failNext(match, times): the next `times` statements whose SQL matches fail like a D1 outage
// would (inside a batch the whole batch is rolled back).
export function fakeD1(): { d1: D1Database; sql: DatabaseSync; failNext: (match: RegExp, times?: number) => void } {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON');
  const dir = join(import.meta.dirname, '..', 'migrations');
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(join(dir, f), 'utf8'));
  const faults: { match: RegExp; times: number }[] = [];
  const trip = (q: string) => {
    const fault = faults.find((f) => f.times > 0 && f.match.test(q));
    if (!fault) return;
    fault.times--;
    throw new Error('D1_ERROR: injected failure');
  };
  const d1 = {
    prepare: (q: string) => new FakeStatement(sql, q, [], trip),
    async batch(stmts: FakeStatement[]) {
      sql.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(s.execSync());
        sql.exec('COMMIT');
        return out;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
    async exec(q: string) {
      sql.exec(q);
      return { count: 0, duration: 0 };
    },
  };
  return { d1: d1 as unknown as D1Database, sql, failNext: (match, times = 1) => void faults.push({ match, times }) };
}

// Like a real fetch, a wait ends with the signal's reason when the caller's timeout fires first.
function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });
}

export type GatewayUserFixture = { id: number; email: string; password: string; role: string; status?: string; totp?: string };

export const READ_KEY = 'test-admin-key';
export const OAUTH_KEY = 'test-oauth-key';
export const FULL_KEY = 'test-full-key'; // a key created with full access: every admin path answers to it

export class FakeGateway {
  users: GatewayUserFixture[] = [];
  accounts: Record<string, unknown>[] = [];
  usage: Record<number, unknown> = {};
  concurrency: Record<number, number> | 'fail' | 'disabled' = {};
  groups: unknown[] = []; // GET /groups/all, as given: tests put malformed items here too
  failGroups = false;
  down = false;
  failAccounts = false;
  failUsage: boolean | ((ids: number[]) => boolean) = false; // true: every chunk; function: the chunks it picks
  delayMs = 0;
  hold: ((path: string, method: string) => Promise<unknown> | undefined) | null = null; // awaited before answering a call
  turnstile: { siteKey: string; valid: Set<string> } | null = null;
  otherCaptcha: string | null = null; // e.g. 'TENCENT_CAPTCHA_VERIFICATION_FAILED'
  publicDown = false;
  calls: { method: string; path: string; headers: Headers; body: unknown }[] = [];

  // Adding an account by OAuth. These endpoints (and reading one account) answer only to OAUTH_KEY.
  oauthSessions = new Map<string, { proxyId: number | null }>(); // session_id -> what generate-auth-url was called with
  oauthCodes: Record<string, Record<string, unknown>> = {}; // code -> the token answer it exchanges for
  authUrl = (n: number) => `https://claude.ai/oauth/authorize?code=true&client_id=test&state=state-${n}`;
  failOauthList = false; // the account list fails for OAUTH_KEY only
  failOauthListTimes = 0; // ... or only its next N calls
  // Outcomes of the next create calls, in order: a number answers with that status and creates
  // nothing; 'network' fails before the gateway did anything; 'lost' creates the account but
  // the answer never arrives. After the script: success.
  // 'busy': the idempotency layer says an earlier attempt with this key is still running.
  // 'mixed': the 409 without envelope that asks an admin to confirm a mixed-channel group.
  createScript: (number | 'network' | 'lost' | 'busy' | 'mixed')[] = [];
  idempotent = new Map<string, unknown>(); // Idempotency-Key -> first answer
  nextAccountId = 1000;
  failPath: string | null = null; // a network failure on this exact path
  hangPath: string | null = null; // never answers on this exact path, until the caller's timeout aborts
  // Proxies, also for OAUTH_KEY only: the list gives every proxy with its password, like the real one.
  proxies: Record<string, unknown>[] = [];
  nextProxyId = 500;
  proxyCreateStatus: number | null = null; // creating a proxy is answered with this status
  // The gateway's own test of a proxy (POST .../proxies/:id/test). Every proxy works unless
  // `proxyTest` answers otherwise for it; like the real one it answers 200 also for a failure.
  proxyTest: ((proxy: Record<string, unknown>) => Record<string, unknown> | undefined) | null = null;
  proxyWorks = { success: true, message: 'Proxy is working', latency_ms: 123.4, ip_address: '203.0.113.77', city: 'Tokyo', region: 'Tokyo', country: 'Japan', country_code: 'JP' };
  private sessionSeq = 0;

  fetch: FetchFn = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path: url.pathname + url.search, headers, body });
    if (this.delayMs) await wait(this.delayMs, init.signal);
    await this.hold?.(url.pathname, method);
    if (this.down || url.pathname === this.failPath) throw new TypeError('fetch failed');
    if (url.pathname === this.hangPath) {
      return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    }
    const ok = (data: unknown) => Response.json({ code: 0, message: 'success', data });
    const err = (status: number, reason = '', message = 'error') => Response.json({ code: status, message, reason }, { status });
    const p = url.pathname;

    if (p === '/api/v1/settings/public') {
      if (this.publicDown) return err(503);
      return ok({ registration_enabled: false, turnstile_enabled: !!this.turnstile, turnstile_site_key: this.turnstile?.siteKey ?? '' });
    }
    if (p === '/api/v1/auth/login' && method === 'POST') {
      if (this.otherCaptcha) return err(400, this.otherCaptcha);
      if (this.turnstile) {
        // Single-use, like real Turnstile tokens.
        if (!this.turnstile.valid.delete(body.turnstile_token)) return err(400, 'TURNSTILE_VERIFICATION_FAILED', 'turnstile verification failed');
      }
      const u = this.users.find((x) => x.email.toLowerCase() === String(body.email).toLowerCase());
      if (!u || u.password !== body.password) return err(401, 'INVALID_CREDENTIALS', 'invalid email or password');
      if (u.status && u.status !== 'active') return err(403, 'USER_NOT_ACTIVE', 'user is not active');
      if (u.totp) return ok({ requires_2fa: true, temp_token: `tmp-SECRET-${u.id}`, user_email_masked: 'x***' });
      return ok({ access_token: `tok-${u.id}`, token_type: 'Bearer', user: { id: u.id } });
    }
    if (p === '/api/v1/auth/login/2fa' && method === 'POST') {
      const u = this.users.find((x) => `tmp-SECRET-${x.id}` === body.temp_token);
      if (!u) return err(400, '', 'Invalid or expired 2FA session');
      if (u.totp !== body.totp_code) return err(400, 'TOTP_INVALID_CODE', 'invalid totp code');
      return ok({ access_token: `tok-${u.id}`, token_type: 'Bearer' });
    }
    if (p === '/api/v1/auth/me') {
      const u = this.users.find((x) => `Bearer tok-${x.id}` === headers.get('authorization'));
      if (!u) return err(401);
      return ok({ id: u.id, email: u.email, role: u.role, status: u.status ?? 'active', username: '', run_mode: 'standard' });
    }
    const key = headers.get('x-api-key');
    if (p.startsWith('/api/v1/admin/') && key !== READ_KEY && key !== OAUTH_KEY && key !== FULL_KEY) return err(401);
    if (p === '/api/v1/admin/accounts' && method === 'GET') {
      const failOnce = key === OAUTH_KEY && this.failOauthListTimes > 0;
      if (failOnce) this.failOauthListTimes--;
      if (this.failAccounts || failOnce || (this.failOauthList && key === OAUTH_KEY)) return err(503, '', '账户查询失败');
      const page = Number(url.searchParams.get('page'));
      let size = Number(url.searchParams.get('page_size'));
      if (size < 1 || size > 100) size = 20;
      const platform = url.searchParams.get('platform');
      const all = platform ? this.accounts.filter((a) => a.platform === platform) : this.accounts;
      const items = all.slice((page - 1) * size, page * size);
      return ok({ items, total: all.length, page, page_size: size, pages: Math.max(1, Math.ceil(all.length / size)) });
    }
    // The read key may only read lists, usage, concurrency and groups; the OAuth key is not used for the last three.
    const oauthPath =
      p === '/api/v1/admin/accounts' ||
      /^\/api\/v1\/admin\/(accounts\/(\d+|generate-auth-url|exchange-code)|proxies|proxies\/all|proxies\/\d+|proxies\/\d+\/test)$/.test(p);
    if (p.startsWith('/api/v1/admin/') && key !== FULL_KEY && oauthPath !== (key === OAUTH_KEY)) return err(403, 'FORBIDDEN', 'insufficient permissions');
    if (p === '/api/v1/admin/proxies/all' && method === 'GET') return ok(this.proxies);
    const oneProxy = /^\/api\/v1\/admin\/proxies\/(\d+)(\/test)?$/.exec(p);
    if (oneProxy && oneProxy[2] && method === 'POST') {
      const proxy = this.proxies.find((x) => x.id === Number(oneProxy[1]));
      if (!proxy) return err(404, 'PROXY_NOT_FOUND', 'proxy not found');
      return ok(this.proxyTest?.(proxy) ?? this.proxyWorks);
    }
    if (oneProxy && !oneProxy[2] && method === 'DELETE') {
      const id = Number(oneProxy[1]);
      // Like the real one: a proxy that an account uses is not deleted.
      if (this.accounts.some((a) => a.proxy_id === id)) return err(409, 'PROXY_IN_USE', 'proxy is used by accounts');
      const at = this.proxies.findIndex((x) => x.id === id);
      if (at < 0) return err(404, 'PROXY_NOT_FOUND', 'proxy not found');
      this.proxies.splice(at, 1);
      return ok({ message: 'deleted' });
    }
    if (p === '/api/v1/admin/proxies' && method === 'POST') {
      const idem = headers.get('idempotency-key');
      if (!idem) return err(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
      // Like a careless upstream, the message quotes what was sent: it must never be passed on.
      const said = `${body.protocol}://${body.username}:${body.password}@${body.host}:${body.port}`;
      if (this.proxyCreateStatus) return err(this.proxyCreateStatus, 'PROXY_REFUSED', `cannot use ${said}`);
      const valid = ['http', 'https', 'socks5', 'socks5h'].includes(body.protocol) && body.name && body.host && body.port >= 1 && body.port <= 65535;
      if (!valid) return err(400, 'INVALID_PROXY', `not a proxy: ${said}`);
      let data = this.idempotent.get(`proxy ${idem}`);
      if (!data) {
        data = { id: this.nextProxyId++, status: 'active', ...body };
        this.proxies.push(data as Record<string, unknown>);
        this.idempotent.set(`proxy ${idem}`, data);
      }
      return ok(data);
    }
    if (p === '/api/v1/admin/accounts/generate-auth-url' && method === 'POST') {
      const n = ++this.sessionSeq;
      const sessionId = `gw-session-SECRET-${n}`;
      this.oauthSessions.set(sessionId, { proxyId: body.proxy_id ?? null });
      return ok({ auth_url: this.authUrl(n), session_id: sessionId });
    }
    if (p === '/api/v1/admin/accounts/exchange-code' && method === 'POST') {
      const session = this.oauthSessions.get(body.session_id);
      const tokens = this.oauthCodes[body.code];
      // Like a careless upstream, the message quotes what was sent: it must never be passed on.
      if (!session || !tokens) return err(400, 'OAUTH_EXCHANGE_FAILED', `token exchange failed for code ${body.code} in ${body.session_id}`);
      if ((body.proxy_id ?? null) !== session.proxyId) return err(400, 'PROXY_MISMATCH', 'proxy differs from the one the link was made with');
      this.oauthSessions.delete(body.session_id); // single use
      return ok({ ...tokens });
    }
    const one = /^\/api\/v1\/admin\/accounts\/(\d+)$/.exec(p);
    if (one && method === 'GET') {
      const found = this.accounts.find((a) => a.id === Number(one[1]));
      return found ? ok(found) : err(404, 'ACCOUNT_NOT_FOUND', 'account not found');
    }
    if (p === '/api/v1/admin/accounts' && method === 'POST') {
      const idem = headers.get('idempotency-key');
      if (!idem) return err(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
      if (body.platform !== 'anthropic' || body.type !== 'oauth' || !body.name || !body.credentials?.access_token) return err(400, 'INVALID_REQUEST');
      const step = this.createScript.shift();
      if (step === 'network') throw new TypeError('fetch failed');
      if (step === 'busy') return err(409, 'IDEMPOTENCY_IN_PROGRESS', 'idempotent request is still processing');
      if (step === 'mixed') {
        return Response.json({ error: 'mixed_channel_warning', message: `group 2 mixes channels; token ${body.credentials.access_token}` }, { status: 409 });
      }
      if (typeof step === 'number') return err(step, 'SCRIPTED_FAILURE', `scripted ${step} for ${body.credentials.access_token}`);
      let data = this.idempotent.get(idem);
      if (!data) {
        const id = this.nextAccountId++;
        this.accounts.push({ id, status: 'active', schedulable: true, rate_limit_reset_at: null, overload_until: null, temp_unschedulable_until: null, ...body });
        data = { id, name: body.name, platform: body.platform, type: body.type, status: 'active' };
        this.idempotent.set(idem, data);
      }
      if (step === 'lost') throw new TypeError('fetch failed');
      return ok(data);
    }
    if (p === '/api/v1/admin/accounts/usage/batch' && method === 'POST') {
      const ids: number[] = body.account_ids;
      if (!ids.length || ids.length > 100) return err(400);
      if (typeof this.failUsage === 'function' ? this.failUsage(ids) : this.failUsage) return err(503);
      const usage: Record<string, unknown> = {};
      for (const id of ids) if (this.usage[id]) usage[id] = this.usage[id];
      return ok({ usage, errors: {} });
    }
    if (p === '/api/v1/admin/ops/concurrency') {
      if (this.concurrency === 'fail') return err(403);
      if (this.concurrency === 'disabled') return ok({ enabled: false, platform: {}, group: {}, account: {} });
      const account: Record<string, unknown> = {};
      for (const [id, n] of Object.entries(this.concurrency)) account[id] = { account_id: Number(id), current_in_use: n, max_capacity: 5 };
      return ok({ enabled: true, platform: {}, group: {}, account });
    }
    if (p === '/api/v1/admin/groups/all' && method === 'GET') return this.failGroups ? err(503) : ok(this.groups);
    return err(404);
  };

  count(prefix: string) {
    return this.calls.filter((c) => c.path.startsWith(prefix)).length;
  }
}

export const SECRET = 'test-session-secret-0123456789abcdef0123456789';
export const ORIGIN = 'https://ext.example.test';

// oauth: also set GATEWAY_OAUTH_KEY, which switches on adding accounts by OAuth (off by default).
// env: extra Worker variables, e.g. ADMIN_KEY_FULL_ACCESS.
export function setup(
  opts: {
    now?: () => number;
    fetch?: FetchFn;
    timeoutMs?: number;
    refreshTimeoutMs?: number;
    oauth?: boolean;
    oauthTimeoutMs?: number;
    oauthRetryDelayMs?: number;
    env?: Partial<Env>;
  } = {},
) {
  const gw = new FakeGateway();
  const { d1, sql, failNext: failSql } = fakeD1();
  const env: Env = {
    DB: d1,
    GATEWAY_BASE_URL: 'https://gw.example.test',
    APP_ORIGIN: ORIGIN,
    GATEWAY_ADMIN_KEY: READ_KEY,
    SESSION_SECRET: SECRET,
    ...(opts.oauth ? { GATEWAY_OAUTH_KEY: OAUTH_KEY } : {}),
    ...opts.env,
  };
  const background: Promise<unknown>[] = [];
  const handle = createApp({
    fetch: opts.fetch ?? gw.fetch,
    now: opts.now,
    gatewayTimeoutMs: opts.timeoutMs,
    refreshTimeoutMs: opts.refreshTimeoutMs,
    oauthTimeoutMs: opts.oauthTimeoutMs,
    oauthRetryDelayMs: opts.oauthRetryDelayMs ?? 1,
    waitUntil: (p) => void background.push(p),
  });
  // Waits for everything handed to waitUntil so far (snapshot refreshes, the rest of an OAuth finish).
  const settle = async () => {
    while (background.length) await background.shift();
  };
  // What the Worker handed to ExecutionContext.waitUntil, per call() in order.
  const waited: Promise<unknown>[] = [];
  const call = async (method: string, path: string, init: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set('cookie', init.cookie);
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    const res = await handle(
      new Request(ORIGIN + path, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }),
      env,
      { waitUntil: (work) => void (waited.push(work), background.push(work)) },
    );
    const text = await res.text();
    return { res, status: res.status, body: text ? JSON.parse(text) : null };
  };
  const login = async (email: string, password: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const r = await call('POST', '/api/login', { body: { email, password, ...extra }, headers });
    const setCookie = r.res.headers.get('set-cookie') ?? '';
    return { ...r, cookie: setCookie.split(';')[0] };
  };
  const addMember = (email: string, accountIds: number[] = [], enabled = 1) => {
    const now = Date.now();
    const { lastInsertRowid } = sql
      .prepare('INSERT INTO members (email, note, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(email, '', enabled, now, now);
    for (const a of accountIds) {
      sql.prepare('INSERT INTO member_accounts (member_id, account_id, created_at) VALUES (?, ?, ?)').run(lastInsertRowid, a, now);
    }
    return Number(lastInsertRowid);
  };
  return { gw, env, sql, failSql, handle, call, login, addMember, settle, waited };
}

export function account(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    name: `account-${id}`,
    platform: 'anthropic',
    type: 'oauth',
    concurrency: 5,
    status: 'active',
    schedulable: true,
    rate_limit_reset_at: null,
    overload_until: null,
    temp_unschedulable_until: null,
    credentials: { email: `owner${id}@gmail.com` },
    extra: {},
    ...over,
  };
}
