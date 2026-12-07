// Request pipeline and API routes.

import { groupsOf, settled, toAdminRow, toMemberRow, toRevealedRow, type MergedAccount } from './accounts.ts';
import { Db, MAX_ASSIGNED_ACCOUNTS, MAX_ATTEMPTS_PER_EMAIL, MAX_ATTEMPTS_PER_IP, type MemberRecord } from './db.ts';
import { GatewayClient, GatewayError, type FetchFn } from './gateway.ts';
import { HttpError, json, errorResponse, readJson, Router, MSG } from './http.ts';
import {
  OAUTH_GATEWAY_TIMEOUT_MS,
  canAddAccounts,
  concurrencyChoice,
  isAccountId,
  oauthKey,
  registerOauthRoutes,
  requireSuitableTemplate,
} from './oauth.ts';
import {
  COOKIE_NAME,
  PENDING_COOKIE,
  clearCookie,
  clearPendingCookie,
  pendingCookie,
  signPending,
  verifyPending,
  newSessionId,
  readCookie,
  sessionCookie,
  sessionTtlSeconds,
  signSession,
  verifySession,
  type Session,
} from './session.ts';
import { SnapshotStore, type WaitUntil } from './snapshot.ts';

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  GATEWAY_BASE_URL: string;
  APP_ORIGIN: string;
  GATEWAY_ADMIN_KEY: string;
  // "true" when GATEWAY_ADMIN_KEY was created with full access on the gateway. It may then also
  // be used for the OAuth endpoints and for creating accounts (see oauthKey in oauth.ts).
  ADMIN_KEY_FULL_ACCESS?: string;
  // Optional separate key for those calls; takes precedence when set.
  GATEWAY_OAUTH_KEY?: string;
  SESSION_SECRET: string;
}

// waitUntil: where background work goes when no ExecutionContext is passed (tests await it).
export type AppDeps = {
  fetch?: FetchFn;
  now?: () => number;
  gatewayTimeoutMs?: number;
  refreshTimeoutMs?: number;
  oauthTimeoutMs?: number;
  oauthRetryDelayMs?: number;
  waitUntil?: WaitUntil;
};

export type Ctx = {
  request: Request;
  env: Env;
  db: Db;
  gw: GatewayClient;
  // Client for the OAuth and create calls (see oauth.ts and oauthKey); null when no key is set.
  gwOauth: GatewayClient | null;
  now: () => number;
  snapshots: SnapshotStore;
  // ExecutionContext.waitUntil: lets a snapshot refresh, or the rest of an OAuth finish, go on
  // after the response was sent or the client has gone.
  waitUntil: WaitUntil;
  siteKey: { current: SiteKeyCache };
  // Called after this service added a gateway account, so lists show it at once: the row is put
  // into the stored snapshot and the snapshot is marked stale, so the next read refreshes it.
  onAccountsChanged: (added?: MergedAccount) => Promise<void>;
  // Pause between create attempts while the gateway says the first one is still running.
  oauthRetryDelayMs: number;
};

const isLocalOrigin = (o: string) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

// requestOrigin: the origin the request itself was addressed to. A matching Origin is same-origin
// by definition; it also covers `wrangler dev`, which rewrites both the URL and a localhost Origin
// to the configured route host.
export function originAllowed(origin: string | null, appOrigin: string, requestOrigin?: string): boolean {
  if (!origin) return true; // non-browser callers; they still need a valid cookie for anything but login
  if (origin === appOrigin.replace(/\/+$/, '') || origin === requestOrigin) return true;
  return isLocalOrigin(appOrigin.replace(/\/+$/, '')) && isLocalOrigin(origin);
}

// Rate-limit key for a client address. One IPv6 user typically controls a whole /64, so
// keying on the full address would give them 2^64 fresh budgets.
export function clientKey(ip: string): string {
  const addr = ip.trim().toLowerCase().split('%')[0];
  if (!addr.includes(':')) return addr || 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped) return mapped[1];
  const halves = addr.split('::');
  if (halves.length > 2) return addr;
  const groups = (s: string) => (s ? s.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : []);
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const fill = halves.length === 2 ? Array(Math.max(0, 8 - head.length - tail.length)).fill('0') : [];
  const full = [...head, ...fill, ...tail];
  return full.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}

export type Authed = { session: Session; member: MemberRecord | null };

async function requireSession(ctx: Ctx): Promise<Authed> {
  const token = readCookie(ctx.request, COOKIE_NAME);
  if (!token) throw new HttpError(401, MSG.notLoggedIn);
  const s = await verifySession(ctx.env.SESSION_SECRET, token, ctx.now());
  if (!s) throw new HttpError(401, MSG.sessionExpired);
  // The server-side row lets logout and member revocation end a session before its cookie expires.
  const rec = await ctx.db.session(s.sid);
  if (!rec || rec.revoked || rec.expires_at <= ctx.now() || rec.uid !== s.uid || rec.role !== s.role) {
    throw new HttpError(401, MSG.sessionExpired);
  }
  if (s.role === 'admin') return { session: s, member: null };
  // Re-read on every request so disabling, deleting or re-binding a member takes effect at once.
  const m = await ctx.db.memberByEmail(s.email);
  if (!m || m.enabled !== 1 || m.gateway_user_id !== s.uid) throw new HttpError(401, MSG.accessRevoked);
  return { session: s, member: m };
}

async function requireAdmin(ctx: Ctx): Promise<Session> {
  const { session } = await requireSession(ctx);
  if (session.role !== 'admin') throw new HttpError(403, MSG.adminOnly);
  return session;
}

function parseId(raw: string): number {
  const id = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(id)) throw new HttpError(404, MSG.memberNotFound);
  return id;
}

function parseNote(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, MSG.badRequest);
  const note = v.trim();
  if (note.length > 500) throw new HttpError(400, MSG.noteTooLong);
  return note;
}

async function login(ctx: Ctx): Promise<Response> {
  const { db, gw, request, env } = ctx;
  const body = await readJson(request);
  const totp = typeof body.totp_code === 'string' ? body.totp_code.trim() : '';
  if (totp && !/^\d{6}$/.test(totp)) throw new HttpError(428, MSG.badTotpFormat, { need_totp: true });
  const turnstile = body.turnstile_token;
  if (turnstile !== undefined && turnstile !== null && (typeof turnstile !== 'string' || turnstile.length > 4096)) {
    throw new HttpError(400, MSG.badRequest);
  }

  // A code submitted while a pending 2FA cookie is valid finishes that login directly with the
  // stored temp_token: the Turnstile token was single-use, so the password step is not repeated.
  const pendingRaw = readCookie(request, PENDING_COOKIE);
  const pending = pendingRaw ? await verifyPending(env.SESSION_SECRET, pendingRaw, ctx.now()) : null;
  const staleCookies = pendingRaw && !pending ? [clearPendingCookie()] : [];
  const usePending = Boolean(totp && pending);

  const email = usePending ? pending!.email : typeof body.email === 'string' ? body.email.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!usePending) {
    if (totp && !password && pendingRaw) throw new HttpError(401, MSG.totpExpired, {}, staleCookies);
    if (!email || !password || email.length > 254 || password.length > 1024) {
      throw new HttpError(400, MSG.credentialsRequired, {}, staleCookies);
    }
  }
  const fail = (status: number, msg: string, extra: Record<string, unknown> = {}, cookies: string[] = []) =>
    new HttpError(status, msg, extra, [...staleCookies, ...cookies]);

  // The attempt is recorded before the gateway call and stays counted unless it ends in a
  // genuine success or a gateway outage. Every other answer (wrong password, wrong code, failed
  // captcha, a 2FA prompt, disabled user, no access) counts, so none of them can be probed for free.
  const ip = clientKey(request.headers.get('cf-connecting-ip') || 'unknown');
  const attempt = await db.beginAttempt(ip, email.toLowerCase(), ctx.now());
  let counted = true;
  try {
    if (attempt.byIp > MAX_ATTEMPTS_PER_IP || attempt.byEmail > MAX_ATTEMPTS_PER_EMAIL) {
      counted = false; // a blocked attempt must not extend the lockout
      throw fail(429, MSG.tooManyAttempts);
    }

    const result = usePending
      ? await gw.login2fa(pending!.tempToken, totp)
      : await gw.login(email, password, { totpCode: totp || undefined, turnstileToken: turnstile || undefined });
    if (result.kind === 'need_totp') {
      const token = await signPending(env.SESSION_SECRET, email, result.tempToken, ctx.now());
      throw fail(428, MSG.needTotp, { need_totp: true }, [pendingCookie(token)]);
    }
    if (result.kind === 'error') {
      const { status, reason, step } = result;
      if (status === 429) {
        // The gateway's per-IP limiter answers before checking anything; its TOTP limit is per user.
        if (!reason.startsWith('TOTP_')) counted = false;
        throw fail(429, reason.startsWith('TOTP_') ? MSG.tooManyAttempts : MSG.gatewayBusy);
      }
      if (reason.startsWith('TURNSTILE_')) throw fail(400, MSG.captchaFailed, { need_captcha: true });
      if (/CAPTCHA/i.test(reason)) throw new GatewayError(`captcha: ${reason}`); // tencent/aliyun: cannot pass
      if (step === '2fa') {
        // The gateway answers an unknown/expired temp_token with a reason-less 400.
        if (usePending && !reason) throw fail(401, MSG.totpExpired, {}, [clearPendingCookie()]);
        throw fail(428, MSG.badTotp, { need_totp: true }); // pending cookie kept until it expires
      }
      if (reason === 'USER_NOT_ACTIVE') throw fail(403, MSG.userDisabled);
      if (status === 403) throw fail(403, MSG.noAccess);
      throw fail(401, MSG.badCredentials);
    }

    const done = pendingRaw ? [clearPendingCookie()] : [];
    const user = await gw.me(result.accessToken);
    if (user.status && user.status !== 'active') throw fail(403, MSG.userDisabled, {}, done);
    const now = ctx.now();
    let role: Session['role'];
    let member: MemberRecord | null = null;
    if (user.role === 'admin') {
      role = 'admin';
    } else {
      const m = await db.memberByEmail(user.email);
      if (!m || m.enabled !== 1) throw fail(403, MSG.noAccess, {}, done);
      member = m;
      // The member row is bound to the first gateway user that logs in with its email; a
      // different gateway user (e.g. the email was re-registered) is refused until an admin resets it.
      if (!(await db.bindAndRecordLogin(m.id, user.id, now))) {
        await db.audit(user.email, 'login.denied', { reason: 'binding_mismatch', member_id: m.id, uid: user.id, ip }, now);
        throw fail(403, MSG.noAccess, {}, done);
      }
      role = 'member';
    }

    const ttl = sessionTtlSeconds(role);
    const sid = newSessionId();
    await db.createSession({ id: sid, uid: user.id, email: user.email, role }, now, now + ttl * 1000);
    await db.audit(user.email, 'login', { role, uid: user.id, ip }, now);
    counted = false;
    const token = await signSession(env.SESSION_SECRET, { sid, uid: user.id, email: user.email, role, exp: Math.floor(now / 1000) + ttl });
    const headers = new Headers({ 'set-cookie': sessionCookie(token, ttl) });
    for (const c of done) headers.append('set-cookie', c);
    return json({ user: { email: user.email, role, can_add_accounts: canAddAccounts(env, member) } }, 200, headers);
  } catch (e) {
    if (e instanceof GatewayError) counted = false;
    throw e;
  } finally {
    if (!counted) await db.forgetAttempt(attempt.id);
  }
}

// Turnstile site key for the login page, from the gateway's public settings. Cached per isolate;
// failures are cached briefly too so a down gateway is not hit on every page load.
type SiteKeyCache = { at: number; ttl: number; value: string | null } | null;
const SITE_KEY_TTL_MS = 5 * 60_000;
const SITE_KEY_FAIL_TTL_MS = 30_000;

async function loginConfig(ctx: Ctx): Promise<Response> {
  const c = ctx.siteKey.current;
  if (c && ctx.now() - c.at < c.ttl) return json({ turnstile_site_key: c.value });
  let value: string | null = null;
  let ttl = SITE_KEY_TTL_MS;
  try {
    value = await ctx.gw.turnstileSiteKey();
  } catch (e) {
    console.error('login-config: gateway failure', e instanceof Error ? e.message : e);
    ttl = SITE_KEY_FAIL_TTL_MS;
  }
  ctx.siteKey.current = { at: ctx.now(), ttl, value };
  return json({ turnstile_site_key: value });
}

async function logout(ctx: Ctx): Promise<Response> {
  const token = readCookie(ctx.request, COOKIE_NAME);
  const s = token ? await verifySession(ctx.env.SESSION_SECRET, token, ctx.now()) : null;
  if (s) await ctx.db.revokeSession(s.sid);
  return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
}

const router = new Router<Ctx>()
  .on('POST', '/api/login', login)
  .on('GET', '/api/login-config', loginConfig)
  .on('POST', '/api/logout', logout)
  .on('GET', '/api/me', async (ctx) => {
    const { session: s, member } = await requireSession(ctx);
    return json({ user: { email: s.email, role: s.role, can_add_accounts: canAddAccounts(ctx.env, member) } });
  })
  .on('GET', '/api/accounts', async (ctx) => {
    const { member } = await requireSession(ctx);
    const allowed = member ? await ctx.db.accountOrigins(member.id) : null;
    // Masking exists to keep names and emails from members. An admin may switch it off for
    // their own view (they can read the same values at /api/admin/accounts anyway); for a
    // member the parameter is ignored.
    const reveal = member === null && new URL(ctx.request.url).searchParams.get('reveal') === '1';
    // A member with nothing assigned needs no gateway data at all.
    if (allowed && allowed.size === 0) {
      return json({ accounts: [], groups: [], updated_at: new Date(ctx.now()).toISOString(), usage_updated_at: null, refreshing: false });
    }
    const { snap, refreshing } = await ctx.snapshots.get(ctx.gw, ctx.now, ctx.waitUntil);
    const rows = allowed ? snap.accounts.filter((a) => allowed.has(a.id)) : snap.accounts;
    const t = ctx.now();
    return json({
      accounts: rows.map((a) => ({ ...(reveal ? toRevealedRow : toMemberRow)(settled(a, t)), origin: allowed?.get(a.id) ?? 'assigned' })),
      // Taken from the rows of this answer, not from the snapshot as a whole: see groupsOf.
      groups: groupsOf(rows, snap.groups),
      updated_at: snap.updated_at,
      usage_updated_at: snap.usage_updated_at,
      refreshing,
    });
  })
  .on('GET', '/api/admin/accounts', async (ctx) => {
    await requireAdmin(ctx);
    const { snap, refreshing } = await ctx.snapshots.get(ctx.gw, ctx.now, ctx.waitUntil);
    const t = ctx.now();
    return json({
      accounts: snap.accounts.map((a) => toAdminRow(settled(a, t))),
      groups: groupsOf(snap.accounts, snap.groups),
      updated_at: snap.updated_at,
      refreshing,
    });
  })
  .on('GET', '/api/admin/members', async (ctx) => {
    await requireAdmin(ctx);
    return json({ members: await ctx.db.listMembers() });
  })
  .on('POST', '/api/admin/members', async (ctx) => {
    const admin = await requireAdmin(ctx);
    const body = await readJson(ctx.request);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) throw new HttpError(400, MSG.invalidEmail);
    const note = parseNote(body.note) ?? '';
    if (await ctx.db.memberByEmail(email)) throw new HttpError(409, MSG.emailExists);
    let member;
    try {
      member = await ctx.db.createMember(email, note, ctx.now());
    } catch (e) {
      // Lost a race with a concurrent create of the same email.
      if (String(e).includes('UNIQUE')) throw new HttpError(409, MSG.emailExists);
      throw e;
    }
    await ctx.db.audit(admin.email, 'member.create', { id: member.id, email, note }, ctx.now());
    return json({ member });
  })
  .on('PUT', '/api/admin/members/:id', async (ctx, p) => {
    const admin = await requireAdmin(ctx);
    const id = parseId(p.id);
    const body = await readJson(ctx.request);
    const note = parseNote(body.note);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw new HttpError(400, MSG.enabledInvalid);
    if (body.reset_binding !== undefined && typeof body.reset_binding !== 'boolean') throw new HttpError(400, MSG.badRequest);
    if (body.can_add_accounts !== undefined && typeof body.can_add_accounts !== 'boolean') throw new HttpError(400, MSG.badRequest);
    const template = body.add_template_account_id as number | null | undefined;
    if (template !== undefined && template !== null && !isAccountId(template)) throw new HttpError(400, MSG.accountIdsInvalid);
    // The concurrency of the accounts this member adds; it may be set whether or not the permission is on.
    const addConcurrency = concurrencyChoice(body.add_concurrency);
    const enabled = body.enabled as boolean | undefined;
    const resetBinding = body.reset_binding === true;
    const canAdd = body.can_add_accounts as boolean | undefined;
    const m = await ctx.db.memberById(id);
    if (!m) throw new HttpError(404, MSG.memberNotFound);
    // The permission is only ever on together with a template. A template is checked against
    // the gateway when it is set or changed; an unchanged one is not, so the permission can
    // always be switched off, whatever state the gateway or its key is in.
    const nextTemplate = template === undefined ? m.add_template_account_id : template;
    if ((canAdd ?? m.can_add_accounts === 1) && nextTemplate === null) throw new HttpError(400, MSG.templateRequired);
    if (isAccountId(template) && template !== m.add_template_account_id) await requireSuitableTemplate(ctx, template);
    await ctx.db.updateMember(id, { note, enabled, resetBinding, canAddAccounts: canAdd, addTemplateAccountId: template, addConcurrency }, ctx.now());
    if (enabled === false || resetBinding) await ctx.db.revokeMemberSessions(m.email);
    await ctx.db.audit(
      admin.email,
      'member.update',
      {
        id,
        note,
        enabled,
        reset_binding: resetBinding || undefined,
        can_add_accounts: canAdd,
        add_template_account_id: template,
        add_concurrency: addConcurrency,
      },
      ctx.now(),
    );
    return json({ member: await ctx.db.member(id) });
  })
  .on('DELETE', '/api/admin/members/:id', async (ctx, p) => {
    const admin = await requireAdmin(ctx);
    const id = parseId(p.id);
    const m = await ctx.db.memberById(id);
    if (!m) throw new HttpError(404, MSG.memberNotFound);
    await ctx.db.deleteMember(id);
    await ctx.db.revokeMemberSessions(m.email);
    await ctx.db.audit(admin.email, 'member.delete', { id, email: m.email }, ctx.now());
    return json({ ok: true });
  })
  .on('PUT', '/api/admin/members/:id/accounts', async (ctx, p) => {
    const admin = await requireAdmin(ctx);
    const id = parseId(p.id);
    const body = await readJson(ctx.request);
    const raw = body.account_ids;
    if (!Array.isArray(raw) || !raw.every((x) => Number.isSafeInteger(x) && (x as number) > 0)) {
      throw new HttpError(400, MSG.accountIdsInvalid);
    }
    const ids = [...new Set(raw as number[])].sort((a, b) => a - b);
    if (ids.length > MAX_ASSIGNED_ACCOUNTS) throw new HttpError(400, MSG.tooManyAccounts);
    if (!(await ctx.db.memberById(id))) throw new HttpError(404, MSG.memberNotFound);
    await ctx.db.replaceAccounts(id, ids, ctx.now());
    await ctx.db.audit(admin.email, 'accounts.assign', { id, account_ids: ids }, ctx.now());
    return json({ member: await ctx.db.member(id) });
  });

registerOauthRoutes(router, requireSession);

export function createApp(deps: AppDeps = {}) {
  const siteKey: { current: SiteKeyCache } = { current: null };
  const now = deps.now ?? (() => Date.now());
  const fetchFn: FetchFn = deps.fetch ?? ((input, init) => fetch(input, init));

  return async function handle(request: Request, env: Env, exec?: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    }
    try {
      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32 || !env.GATEWAY_BASE_URL || !env.APP_ORIGIN) {
        console.error('missing or weak configuration: SESSION_SECRET / GATEWAY_BASE_URL / APP_ORIGIN');
        throw new HttpError(500, MSG.serverMisconfigured);
      }
      if (request.method !== 'GET' && request.method !== 'HEAD' && !originAllowed(request.headers.get('origin'), env.APP_ORIGIN, url.origin)) {
        throw new HttpError(403, MSG.badOrigin);
      }
      const { handler, params } = router.match(request.method === 'HEAD' ? 'GET' : request.method, url.pathname);
      const snapshots = new SnapshotStore(env.DB, deps.refreshTimeoutMs);
      const ctx: Ctx = {
        request,
        env,
        db: new Db(env.DB),
        gw: new GatewayClient(env.GATEWAY_BASE_URL, env.GATEWAY_ADMIN_KEY ?? '', fetchFn, deps.gatewayTimeoutMs),
        gwOauth: oauthKey(env)
          ? new GatewayClient(env.GATEWAY_BASE_URL, oauthKey(env), fetchFn, deps.oauthTimeoutMs ?? OAUTH_GATEWAY_TIMEOUT_MS)
          : null,
        now,
        snapshots,
        // Without either, background work still runs; it just is not tied to the request's lifetime.
        waitUntil: exec ? (p) => exec.waitUntil(p) : (deps.waitUntil ?? (() => {})),
        siteKey,
        onAccountsChanged: (added) => snapshots.accountAdded(added),
        oauthRetryDelayMs: deps.oauthRetryDelayMs ?? 3000,
      };
      return await handler(ctx, params);
    } catch (e) {
      if (e instanceof HttpError) {
        const res = errorResponse(e);
        // Any 401 means the cookie is useless; drop it so the browser stops sending it.
        if (e.status === 401) res.headers.append('set-cookie', clearCookie());
        return res;
      }
      if (e instanceof GatewayError) {
        console.error('gateway failure', e.detail);
        const msg = e.detail.startsWith('captcha')
          ? MSG.captchaRequired
          : url.pathname === '/api/login'
            ? MSG.gatewayUnavailable
            : MSG.gatewayDataUnavailable;
        return errorResponse(new HttpError(502, msg));
      }
      console.error('unhandled error', e);
      return errorResponse(new HttpError(500, MSG.serverError));
    }
  };
}
