import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { verifyPending } from '../src/session.ts';

function withTurnstile() {
  const t = setup();
  t.gw.users = [
    { id: 1, email: 'boss@example.com', password: 'pw', role: 'admin' },
    { id: 4, email: 'twofa@example.com', password: 'pw-2fa', role: 'admin', totp: '123456' },
  ];
  t.gw.turnstile = { siteKey: '0x4AAA-site-key', valid: new Set(['tok-a', 'tok-b', 'tok-c']) };
  return t;
}

// Collects every Set-Cookie and the raw text of every response, to prove nothing leaks.
function cookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const eq = pair.indexOf('=');
    out[pair.slice(0, eq)] = c;
  }
  return out;
}
const value = (setCookie: string) => setCookie.split(';')[0];

test('login-config exposes the site key, caches 5 min, null when disabled or down', async () => {
  let now = Date.now();
  const t = setup({ now: () => now });
  t.gw.turnstile = { siteKey: 'site-1', valid: new Set() };
  const r = await t.call('GET', '/api/login-config');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { turnstile_site_key: 'site-1' });
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
  t.gw.turnstile = null;
  now += 4 * 60_000;
  assert.deepEqual((await t.call('GET', '/api/login-config')).body, { turnstile_site_key: 'site-1' });
  assert.equal(t.gw.count('/api/v1/settings/public'), 1);
  now += 2 * 60_000;
  assert.deepEqual((await t.call('GET', '/api/login-config')).body, { turnstile_site_key: null });

  const d = setup();
  d.gw.publicDown = true;
  const down = await d.call('GET', '/api/login-config');
  assert.equal(down.status, 200);
  assert.deepEqual(down.body, { turnstile_site_key: null });
  d.gw.down = true;
  assert.deepEqual((await setup().call('GET', '/api/login-config')).body.turnstile_site_key, null);
});

test('turnstile token is forwarded; a rejected token is a counted 400 with need_captcha', async () => {
  const t = withTurnstile();
  const ok = await t.login('boss@example.com', 'pw', { turnstile_token: 'tok-a' });
  assert.equal(ok.status, 200);
  const sent = t.gw.calls.find((c) => c.path === '/api/v1/auth/login')!.body as Record<string, unknown>;
  assert.deepEqual(sent, { email: 'boss@example.com', password: 'pw', turnstile_token: 'tok-a' });

  const reused = await t.login('boss@example.com', 'pw', { turnstile_token: 'tok-a' });
  assert.equal(reused.status, 400);
  assert.deepEqual(reused.body, { error: '人机验证未通过，请重试', need_captcha: true });
  assert.equal((await t.login('boss@example.com', 'pw')).body.need_captcha, true);
  assert.equal(t.sql.prepare('SELECT COUNT(*) AS n FROM login_attempts').get()!.n, 2, 'both captcha failures counted');

  assert.equal((await t.login('boss@example.com', 'pw', { turnstile_token: 'x'.repeat(4097) })).status, 400);
  assert.equal((await t.login('boss@example.com', 'pw', { turnstile_token: 5 })).status, 400);
});

test('captcha kinds we cannot pass still give the plain 502', async () => {
  const t = withTurnstile();
  t.gw.otherCaptcha = 'TENCENT_CAPTCHA_VERIFICATION_FAILED';
  const r = await t.login('boss@example.com', 'pw', { turnstile_token: 'tok-a' });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, '网关已开启人机验证，暂时无法在此登录，请联系管理员。');
});

test('2FA with Turnstile: pending cookie carries the encrypted temp token; code step skips the password step', async () => {
  const t = withTurnstile();
  const r1 = await t.login('twofa@example.com', 'pw-2fa', { turnstile_token: 'tok-a' });
  assert.equal(r1.status, 428);
  assert.equal(r1.body.need_totp, true);
  const pc = cookies(r1.res).ext_pending;
  for (const part of ['HttpOnly', 'Secure', 'Max-Age=300']) assert.ok(pc.includes(part), part);
  const raw = value(pc).slice('ext_pending='.length);
  const decoded = Buffer.from(raw.split('.')[0], 'base64url').toString();
  assert.ok(!decoded.includes('tmp-SECRET'), 'temp token not readable in the cookie');
  assert.ok(!pc.includes('tmp-SECRET'));
  assert.ok(!JSON.stringify(r1.body).includes('tmp-SECRET'));
  const pending = await verifyPending(t.env.SESSION_SECRET, raw, Date.now());
  assert.equal(pending?.tempToken, 'tmp-SECRET-4');
  assert.equal(pending?.email, 'twofa@example.com');

  // Wrong code: pending cookie is kept (not cleared), and the attempt counts.
  const loginsBefore = t.gw.count('/api/v1/auth/login');
  const bad = await t.call('POST', '/api/login', { body: { totp_code: '000000' }, cookie: value(pc) });
  assert.equal(bad.status, 428);
  assert.equal(bad.body.error, '验证码错误，请重试');
  assert.equal(cookies(bad.res).ext_pending, undefined);

  // Right code, no password and no new Turnstile token: completes via /login/2fa only.
  const ok = await t.call('POST', '/api/login', { body: { totp_code: '123456', password: 'ignored' }, cookie: value(pc) });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.role, 'admin');
  const c = cookies(ok.res);
  assert.ok(c.ext_session.includes('Max-Age=7200'));
  assert.ok(c.ext_pending.includes('Max-Age=0'), 'pending cookie cleared on success');
  assert.equal(t.gw.count('/api/v1/auth/login'), loginsBefore + 2, 'only the two /login/2fa calls, no repeated password step');
  assert.equal(t.gw.calls.filter((x) => x.path === '/api/v1/auth/login').length, 1);
  for (const r of [r1, bad, ok]) assert.ok(!JSON.stringify(r.body).includes('tmp-SECRET'));
  assert.equal(t.sql.prepare('SELECT COUNT(*) AS n FROM login_attempts').get()!.n, 2, 'prompt and wrong code counted; success not');
});

test('expired or tampered pending cookie is cleared and asks to log in again', async () => {
  let now = Date.now();
  const t = setup({ now: () => now });
  t.gw.users = [{ id: 4, email: 'twofa@example.com', password: 'pw-2fa', role: 'admin', totp: '123456' }];
  const r1 = await t.login('twofa@example.com', 'pw-2fa');
  const pc = value(cookies(r1.res).ext_pending);
  now += 301_000;
  const late = await t.call('POST', '/api/login', { body: { totp_code: '123456' }, cookie: pc });
  assert.equal(late.status, 401);
  assert.equal(late.body.error, '两步验证已过期，请重新登录。');
  assert.ok(cookies(late.res).ext_pending.includes('Max-Age=0'));

  now = Date.now();
  const tampered = pc.slice(0, -3) + (pc.endsWith('AAA') ? 'BBB' : 'AAA');
  assert.equal((await t.call('POST', '/api/login', { body: { totp_code: '123456' }, cookie: tampered })).status, 401);

  // A session cookie cannot be used as a pending cookie (separate MAC purpose) and vice versa.
  const s = await t.login('twofa@example.com', 'pw-2fa', { totp_code: '123456' });
  assert.equal(s.status, 200);
  const asPending = 'ext_pending=' + s.cookie.slice('ext_session='.length);
  assert.equal((await t.call('POST', '/api/login', { body: { totp_code: '123456' }, cookie: asPending })).status, 401);
  assert.equal((await t.call('GET', '/api/me', { cookie: 'ext_session=' + pc.slice('ext_pending='.length) })).status, 401);
});

test('gateway-side 2FA session expiry clears the pending cookie', async () => {
  const t = withTurnstile();
  const r1 = await t.login('twofa@example.com', 'pw-2fa', { turnstile_token: 'tok-a' });
  const pc = value(cookies(r1.res).ext_pending);
  t.gw.users = t.gw.users.map((u) => (u.id === 4 ? { ...u, id: 40 } : u)); // temp token no longer known
  const r = await t.call('POST', '/api/login', { body: { totp_code: '123456' }, cookie: pc });
  assert.equal(r.status, 401);
  assert.ok(cookies(r.res).ext_pending.includes('Max-Age=0'));
});

test('rate limits apply to the 2FA step', async () => {
  const t = withTurnstile();
  const r1 = await t.login('twofa@example.com', 'pw-2fa', { turnstile_token: 'tok-a' });
  const pc = value(cookies(r1.res).ext_pending);
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await t.call('POST', '/api/login', { body: { totp_code: '000000' }, cookie: pc })).status);
  assert.deepEqual(statuses, [...Array(9).fill(428), 429, 429]);
  assert.equal((await t.call('POST', '/api/login', { body: { totp_code: '123456' }, cookie: pc })).status, 429);
});
