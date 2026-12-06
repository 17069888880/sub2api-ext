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
  rate_limit_reset_at?: string | null;
  overload_until?: string | null;
  temp_unschedulable_until?: string | null;
  // OpenAI accounts keep the address under `email`, Anthropic OAuth accounts under `email_address`.
  credentials?: { email?: string; email_address?: string } | null;
  extra?: { email?: string; email_address?: string } | null;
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

  private async admin<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('x-api-key', this.adminKey);
    headers.set('accept', 'application/json');
    const { status, body } = await this.call<T>(path, { ...init, headers });
    if (status !== 200 || body.code !== 0 || body.data == null) {
      throw new GatewayError(`${path}: status ${status} code ${body.code ?? '-'}`);
    }
    return body.data;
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

  async listAccounts(): Promise<GatewayAccount[]> {
    type Page = { items?: GatewayAccount[]; pages?: number };
    const get = (page: number) => this.admin<Page>(`/api/v1/admin/accounts?page=${page}&page_size=${PAGE_SIZE}`);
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
