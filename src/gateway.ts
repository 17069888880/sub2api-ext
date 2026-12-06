// HTTP client for the sub2api gateway. Every call is bounded by a timeout and never throws
// raw network errors upward: callers get either a parsed envelope or a GatewayError.

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export type Envelope<T = unknown> = { code?: number; message?: string; reason?: string; data?: T };

export class GatewayError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

export type GatewayAccount = {
  id: number;
  name?: string;
  platform?: string;
  type?: string;
  concurrency?: number;
  status?: string;
  schedulable?: boolean;
  group_ids?: number[] | null; // left out for an account in no group
  rate_limit_reset_at?: string | null;
  overload_until?: string | null;
  temp_unschedulable_until?: string | null;
  notes?: string | null;
  // OpenAI accounts keep the address under `email`, Anthropic OAuth accounts under `email_address`.
  credentials?: ({ email?: string; email_address?: string } & Record<string, unknown>) | null;
  extra?: ({ email?: string; email_address?: string } & Record<string, unknown>) | null;
};

// One account as GET /api/v1/admin/accounts/:id returns it (the gateway has already removed the
// secret values from `credentials`).
export type GatewayAccountDetail = GatewayAccount & {
  proxy_id?: number | null;
  priority?: number;
  rate_multiplier?: number;
  load_factor?: number | null;
  group_ids?: number[] | null;
};

// Answer of exchange-code: access_token, refresh_token, expiry, scope, org_uuid, account_uuid,
// email_address. Secret: it goes back to the gateway inside the create call and nowhere else.
export type OauthTokens = Record<string, unknown>;

// A gateway answer that is not a success. `reason` is the envelope's machine-readable reason
// (like USER_NOT_ACTIVE), kept only when it looks like one: never free text, which could quote
// what was sent.
export type GatewayRefusal = { ok: false; status: number; reason: string };
export const MIXED_CHANNEL_WARNING = 'MIXED_CHANNEL_WARNING';

// A proxy as GET /api/v1/admin/proxies/all lists it. `password` is a secret.
export type GatewayProxy = { id: number; protocol?: unknown; host?: unknown; port?: unknown; username?: unknown; password?: unknown };

// What POST /api/v1/admin/proxies/:id/test answers. Nothing in it is passed on as it is.
export type GatewayProxyTest = {
  success?: unknown;
  message?: unknown;
  latency_ms?: unknown;
  ip_address?: unknown;
  city?: unknown;
  region?: unknown;
  country?: unknown;
};

export type GatewayWindow = { utilization?: number; utilization_unknown?: boolean; resets_at?: string | null } | null;
export type GatewayUsage = Record<string, GatewayWindow | unknown>;

export type GatewayUser = { id: number; email: string; role: string; status: string };

export type LoginResult =
  | { kind: 'token'; accessToken: string }
  | { kind: 'need_totp'; tempToken: string }
  | { kind: 'error'; status: number; reason: string; step: 'password' | '2fa' };

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' };
const PAGE_SIZE = 100; // the scoped-key list silently falls back to 20 above 100
const USAGE_CHUNK = 100; // usage/batch rejects more than 100 ids
const MAX_PAGES = 200;

export class GatewayClient {
  constructor(
    private readonly baseUrl: string,
    private readonly adminKey: string,
    private readonly fetchFn: FetchFn,
    private readonly timeoutMs = 10_000,
  ) {}

  // The same client with another per-call timeout: a background refresh can wait longer than a login.
  withTimeout(timeoutMs: number): GatewayClient {
    return new GatewayClient(this.baseUrl, this.adminKey, this.fetchFn, timeoutMs);
  }

  private async call<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: Envelope<T> }> {
    let res: Response;
    try {
      res = await this.fetchFn(this.baseUrl.replace(/\/+$/, '') + path, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new GatewayError(`${path}: ${e instanceof Error ? e.name : 'fetch failed'}`);
    }
    let body: Envelope<T> = {};
    try {
      body = (await res.json()) as Envelope<T>;
    } catch {
      // Non-JSON (proxy error page etc.): fall through with an empty envelope.
    }
    if (!body || typeof body !== 'object') body = {};
    return { status: res.status, body };
  }

  // A call with the key. Returns whatever the gateway answered; only a network error or timeout throws.
  private keyed<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: Envelope<T> }> {
    const headers = new Headers(init.headers);
    headers.set('x-api-key', this.adminKey);
    headers.set('accept', 'application/json');
    return this.call<T>(path, { ...init, headers });
  }

  private async admin<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { status, body } = await this.keyed<T>(path, init);
    if (status !== 200 || body.code !== 0 || body.data == null) {
      throw new GatewayError(`${path}: status ${status} code ${body.code ?? '-'}`);
    }
    return body.data;
  }

  private post<T>(path: string, payload: unknown, headers: Record<string, string> = {}) {
    return this.keyed<T>(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
  }

  // POST /api/v1/auth/login, then /login/2fa when a code is supplied. Gateway statuses are
  // returned (not thrown) so the caller can tell bad credentials from an outage.
  async login(email: string, password: string, opts: { totpCode?: string; turnstileToken?: string } = {}): Promise<LoginResult> {
    const body: Record<string, string> = { email, password };
    if (opts.turnstileToken) body.turnstile_token = opts.turnstileToken;
    const first = await this.call<{ access_token?: string; requires_2fa?: boolean; temp_token?: string }>('/api/v1/auth/login', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    const step = loginStep(first.status, first.body, 'password');
    if (step.kind !== 'need_totp' || !opts.totpCode) return step;
    return this.login2fa(step.tempToken, opts.totpCode);
  }

  async login2fa(tempToken: string, totpCode: string): Promise<LoginResult> {
    const res = await this.call<{ access_token?: string }>('/api/v1/auth/login/2fa', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ temp_token: tempToken, totp_code: totpCode }),
    });
    const result = loginStep(res.status, res.body, '2fa');
    // A second 2FA prompt here would be a gateway bug; treat it as an outage, not a loop.
    if (result.kind === 'need_totp') throw new GatewayError('2fa step asked for 2fa again');
    return result;
  }

  // Public, unauthenticated settings; only the Turnstile fields are used.
  async turnstileSiteKey(): Promise<string | null> {
    const { status, body } = await this.call<{ turnstile_enabled?: boolean; turnstile_site_key?: string }>(
      '/api/v1/settings/public',
      { headers: { accept: 'application/json' } },
    );
    if (status !== 200 || body.code !== 0 || !body.data) throw new GatewayError(`/settings/public: status ${status}`);
    const key = body.data.turnstile_site_key;
    return body.data.turnstile_enabled === true && typeof key === 'string' && key ? key : null;
  }

  async me(accessToken: string): Promise<GatewayUser> {
    const { status, body } = await this.call<GatewayUser>('/api/v1/auth/me', {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    });
    const u = body.data;
    if (status !== 200 || body.code !== 0 || !u || typeof u.id !== 'number' || typeof u.email !== 'string') {
      throw new GatewayError(`/auth/me: status ${status}`);
    }
    return { id: u.id, email: u.email, role: String(u.role ?? ''), status: String(u.status ?? '') };
  }

  async listAccounts(filter: { platform?: string } = {}): Promise<GatewayAccount[]> {
    type Page = { items?: GatewayAccount[]; pages?: number };
    const only = filter.platform ? `platform=${encodeURIComponent(filter.platform)}&` : '';
    const get = (page: number) => this.admin<Page>(`/api/v1/admin/accounts?${only}page=${page}&page_size=${PAGE_SIZE}`);
    const first = await get(1);
    const pages = Math.min(Math.max(1, Number(first.pages) || 1), MAX_PAGES);
    // The scoped list filters items after paging, so a page can be short or empty while later
    // pages still hold accounts: walk by `pages`, not by item count.
    const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => get(i + 2)));
    const seen = new Set<number>();
    const out: GatewayAccount[] = [];
    for (const p of [first, ...rest]) {
      for (const a of p.items ?? []) {
        if (a && typeof a.id === 'number' && !seen.has(a.id)) {
          seen.add(a.id);
          out.push(a);
        }
      }
    }
    return out;
  }

  // Usage is decorative: a failed chunk never fails the caller. Its ids come back in `failed`, so
  // those accounts can keep the usage they already had.
  async usage(ids: number[]): Promise<{ usage: Map<number, GatewayUsage>; failed: Set<number> }> {
    const out = new Map<number, GatewayUsage>();
    const failed = new Set<number>();
    const chunks: number[][] = [];
    for (let i = 0; i < ids.length; i += USAGE_CHUNK) chunks.push(ids.slice(i, i + USAGE_CHUNK));
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const data = await this.admin<{ usage?: Record<string, GatewayUsage> }>('/api/v1/admin/accounts/usage/batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ account_ids: chunk, force: false }),
          });
          for (const [id, u] of Object.entries(data.usage ?? {})) if (u && typeof u === 'object') out.set(Number(id), u);
        } catch {
          for (const id of chunk) failed.add(id);
        }
      }),
    );
    return { usage: out, failed };
  }

  // Returns null when ops monitoring is unavailable or disabled; capacity.current is then unknown.
  async concurrency(): Promise<Map<number, number> | null> {
    try {
      const data = await this.admin<{ enabled?: boolean; account?: Record<string, { current_in_use?: number }> }>(
        '/api/v1/admin/ops/concurrency',
      );
      if (data.enabled === false) return null;
      const out = new Map<number, number>();
      for (const [id, info] of Object.entries(data.account ?? {})) {
        if (info && typeof info.current_in_use === 'number') out.set(Number(id), info.current_in_use);
      }
      return out;
    } catch {
      return null;
    }
  }

  // Every group of the gateway, to give the ids in an account's `group_ids` a name. Items without
  // a usable id or name are skipped. Throws when the call fails: the caller decides what an
  // answer without groups means (an empty list is an answer: the gateway has no groups).
  async listGroups(): Promise<{ id: number; name: string; platform: string }[]> {
    const path = '/api/v1/admin/groups/all';
    const data = await this.admin<unknown>(path);
    if (!Array.isArray(data)) throw new GatewayError(`${path}: not a list`);
    const out = new Map<number, { id: number; name: string; platform: string }>();
    for (const g of data) {
      if (!g || typeof g !== 'object' || !Number.isSafeInteger(g.id) || g.id <= 0) continue;
      if (typeof g.name !== 'string' || !g.name.trim() || out.has(g.id)) continue;
      out.set(g.id, { id: g.id, name: g.name, platform: typeof g.platform === 'string' ? g.platform : '' });
    }
    return [...out.values()];
  }

  // The calls below repeat what the gateway's own admin UI does to add an Anthropic account by
  // OAuth. They need the key with write permission (GATEWAY_OAUTH_KEY). Their errors carry the
  // path and status only: never a request or response body, which hold the code and the tokens.

  // null when the gateway says there is no such account.
  async account(id: number): Promise<GatewayAccountDetail | null> {
    const path = `/api/v1/admin/accounts/${id}`;
    const { status, body } = await this.keyed<GatewayAccountDetail>(path);
    if (status === 404) return null;
    const a = body.data;
    if (status !== 200 || body.code !== 0 || !a || typeof a !== 'object' || typeof a.id !== 'number') {
      throw new GatewayError(`${path}: status ${status} code ${body.code ?? '-'}`);
    }
    return a;
  }

  async generateAuthUrl(proxyId: number | null): Promise<{ authUrl: string; sessionId: string }> {
    const path = '/api/v1/admin/accounts/generate-auth-url';
    const { status, body } = await this.post<{ auth_url?: unknown; session_id?: unknown }>(path, withProxy({}, proxyId));
    const d = body.data;
    if (status !== 200 || body.code !== 0 || !d || typeof d.auth_url !== 'string' || typeof d.session_id !== 'string' || !d.session_id) {
      throw new GatewayError(`${path}: status ${status} code ${body.code ?? '-'}`);
    }
    // The link is opened by the browser: accept nothing but a plain https URL.
    let url: URL | null = null;
    try {
      url = new URL(d.auth_url);
    } catch {
      // handled below
    }
    if (url?.protocol !== 'https:') throw new GatewayError(`${path}: auth_url is not an https URL`);
    return { authUrl: url.href, sessionId: d.session_id };
  }

  async exchangeCode(sessionId: string, code: string, proxyId: number | null): Promise<{ ok: true; tokens: OauthTokens } | GatewayRefusal> {
    const { status, body } = await this.post<OauthTokens>(
      '/api/v1/admin/accounts/exchange-code',
      withProxy({ session_id: sessionId, code }, proxyId),
    );
    const d = body.data;
    if (status !== 200 || body.code !== 0 || !d || typeof d !== 'object' || Array.isArray(d) || typeof d.access_token !== 'string' || !d.access_token) {
      return refusal(status, body);
    }
    return { ok: true, tokens: d };
  }

  // The gateway requires an Idempotency-Key here; repeating a call with the same key cannot create a second account.
  async createAccount(payload: Record<string, unknown>, idempotencyKey: string): Promise<{ ok: true; id: number; name: string | null } | GatewayRefusal> {
    const { status, body } = await this.post<{ id?: unknown; name?: unknown }>('/api/v1/admin/accounts', payload, {
      'idempotency-key': idempotencyKey,
    });
    // One refusal comes without the envelope: 409 { error: "mixed_channel_warning", message }.
    // The gateway wants an admin to confirm that the groups mix accounts of different channels;
    // that confirmation (`confirm_mixed_channel_risk`) is never sent from here.
    if (status === 409 && (body as { error?: unknown }).error === 'mixed_channel_warning') {
      return { ok: false, status, reason: MIXED_CHANNEL_WARNING };
    }
    const d = body.data;
    if (status !== 200 || body.code !== 0 || !d || !Number.isSafeInteger(d.id) || (d.id as number) <= 0) return refusal(status, body);
    return { ok: true, id: d.id as number, name: typeof d.name === 'string' ? d.name : null };
  }

  // Every proxy the gateway has, passwords included. They are compared with the one a new
  // account is to use (so the same proxy is not stored twice) and go nowhere else.
  async listProxies(): Promise<GatewayProxy[]> {
    const path = '/api/v1/admin/proxies/all';
    const data = await this.admin<unknown>(path);
    if (!Array.isArray(data)) throw new GatewayError(`${path}: not a list`);
    return data.filter((p): p is GatewayProxy => !!p && typeof p === 'object' && Number.isSafeInteger(p.id) && p.id > 0);
  }

  // Like createAccount, this needs an Idempotency-Key. The body holds the proxy's password.
  async createProxy(
    proxy: { name: string; protocol: string; host: string; port: number; username: string; password: string },
    idempotencyKey: string,
  ): Promise<{ ok: true; id: number } | GatewayRefusal> {
    const { status, body } = await this.post<{ id?: unknown }>('/api/v1/admin/proxies', proxy, { 'idempotency-key': idempotencyKey });
    const d = body.data;
    if (status !== 200 || body.code !== 0 || !d || !Number.isSafeInteger(d.id) || (d.id as number) <= 0) return refusal(status, body);
    return { ok: true, id: d.id as number };
  }

  // The gateway's own test of one of its proxies: it connects through it and reports. The answer
  // is a success (HTTP 200) also when the proxy does not work; `message` is then the gateway's
  // free text, which may quote the proxy's address or credentials and is for keywords only.
  async testProxy(id: number): Promise<GatewayProxyTest> {
    const data = await this.admin<GatewayProxyTest>(`/api/v1/admin/proxies/${id}/test`, { method: 'POST' });
    if (typeof data !== 'object') throw new GatewayError(`/api/v1/admin/proxies/${id}/test: not an object`);
    return data;
  }

  // Removes a proxy record. The gateway refuses when an account uses the proxy. False when it
  // was not deleted, whatever the reason; a network error or timeout throws.
  async deleteProxy(id: number): Promise<boolean> {
    const { status, body } = await this.keyed(`/api/v1/admin/proxies/${id}`, { method: 'DELETE' });
    return status === 200 && body.code === 0;
  }
}

const withProxy = (payload: Record<string, unknown>, proxyId: number | null) => (proxyId === null ? payload : { ...payload, proxy_id: proxyId });

function refusal(status: number, body: Envelope): GatewayRefusal {
  const reason = typeof body.reason === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(body.reason) ? body.reason : '';
  return { ok: false, status, reason };
}

function loginStep(
  status: number,
  body: Envelope<{ access_token?: string; requires_2fa?: boolean; temp_token?: string }>,
  step: 'password' | '2fa',
): LoginResult {
  if (status === 200 && body.code === 0 && body.data) {
    if (body.data.requires_2fa && body.data.temp_token) return { kind: 'need_totp', tempToken: body.data.temp_token };
    if (body.data.access_token) return { kind: 'token', accessToken: body.data.access_token };
  }
  if (status >= 400 && status < 500) return { kind: 'error', status, reason: String(body.reason ?? ''), step };
  throw new GatewayError(`login: status ${status}`);
}
