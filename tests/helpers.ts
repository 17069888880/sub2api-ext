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
  ) {}
  bind(...params: unknown[]) {
    return new FakeStatement(this.db, this.sql, params as SQLInputValue[]);
  }
  async first<T>(col?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.params).map((r) => ({ ...r })) as T[], success: true, meta: {} };
  }
  async run() {
    const r = this.db.prepare(this.sql).run(...this.params);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  // Synchronous, so a batch runs as one uninterrupted transaction even with parallel requests.
  execSync() {
    const st = this.db.prepare(this.sql);
    if (st.columns().length) return { results: st.all(...this.params).map((r) => ({ ...r })), success: true, meta: {} };
    const r = st.run(...this.params);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export function fakeD1(): { d1: D1Database; sql: DatabaseSync } {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON');
  const dir = join(import.meta.dirname, '..', 'migrations');
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(join(dir, f), 'utf8'));
  const d1 = {
    prepare: (q: string) => new FakeStatement(sql, q),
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
  return { d1: d1 as unknown as D1Database, sql };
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

export class FakeGateway {
  users: GatewayUserFixture[] = [];
  accounts: Record<string, unknown>[] = [];
  usage: Record<number, unknown> = {};
  concurrency: Record<number, number> | 'fail' | 'disabled' = {};
  down = false;
  failAccounts = false;
  failUsage: boolean | ((ids: number[]) => boolean) = false; // true: every chunk; function: the chunks it picks
  delayMs = 0;
  hold: ((path: string) => Promise<unknown> | undefined) | null = null; // awaited before answering a call
  turnstile: { siteKey: string; valid: Set<string> } | null = null;
  otherCaptcha: string | null = null; // e.g. 'TENCENT_CAPTCHA_VERIFICATION_FAILED'
  publicDown = false;
  calls: { method: string; path: string; headers: Headers; body: unknown }[] = [];

  fetch: FetchFn = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path: url.pathname + url.search, headers, body });
    if (this.delayMs) await wait(this.delayMs, init.signal);
    await this.hold?.(url.pathname);
    if (this.down) throw new TypeError('fetch failed');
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
    if (p.startsWith('/api/v1/admin/') && headers.get('x-api-key') !== 'test-admin-key') return err(401);
    if (p === '/api/v1/admin/accounts' && method === 'GET') {
      if (this.failAccounts) return err(503, '', '账户查询失败');
      const page = Number(url.searchParams.get('page'));
      let size = Number(url.searchParams.get('page_size'));
      if (size < 1 || size > 100) size = 20;
      const items = this.accounts.slice((page - 1) * size, page * size);
      return ok({ items, total: this.accounts.length, page, page_size: size, pages: Math.max(1, Math.ceil(this.accounts.length / size)) });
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
    return err(404);
  };

  count(prefix: string) {
    return this.calls.filter((c) => c.path.startsWith(prefix)).length;
  }
}

export const SECRET = 'test-session-secret-0123456789abcdef0123456789';
export const ORIGIN = 'https://ext.example.test';

export function setup(opts: { now?: () => number; fetch?: FetchFn; timeoutMs?: number; refreshTimeoutMs?: number } = {}) {
  const gw = new FakeGateway();
  const { d1, sql } = fakeD1();
  const env: Env = {
    DB: d1,
    GATEWAY_BASE_URL: 'https://gw.example.test',
    APP_ORIGIN: ORIGIN,
    GATEWAY_ADMIN_KEY: 'test-admin-key',
    SESSION_SECRET: SECRET,
  };
  const background: Promise<unknown>[] = [];
  const handle = createApp({
    fetch: opts.fetch ?? gw.fetch,
    now: opts.now,
    gatewayTimeoutMs: opts.timeoutMs,
    refreshTimeoutMs: opts.refreshTimeoutMs,
    waitUntil: (p) => void background.push(p),
  });
  // Waits for everything handed to waitUntil so far (snapshot refreshes).
  const settle = async () => {
    while (background.length) await background.shift();
  };
  const call = async (method: string, path: string, init: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set('cookie', init.cookie);
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    const res = await handle(
      new Request(ORIGIN + path, { method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }),
      env,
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
    for (const a of accountIds) sql.prepare('INSERT INTO member_accounts VALUES (?, ?, ?)').run(lastInsertRowid, a, now);
    return Number(lastInsertRowid);
  };
  return { gw, env, sql, handle, call, login, addMember, settle };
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
