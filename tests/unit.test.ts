import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveStatus, maskEmail, maskName, mergeAccount, settled } from '../src/accounts.ts';
import { signSession, verifySession } from '../src/session.ts';
import { clientKey, originAllowed } from '../src/app.ts';
import { account } from './helpers.ts';

test('maskName keeps two characters and hides short names', () => {
  assert.equal(maskName('claude-main'), 'cl*********');
  assert.equal(maskName('abc'), 'ab*');
  assert.equal(maskName('ab'), 'a*');
  assert.equal(maskName('a'), '*');
  assert.equal(maskName(''), '');
  assert.equal(maskName('张三丰账号'), '张三***');
  assert.equal(maskName('😀👍🏽xyz'), '😀👍🏽***');
  assert.equal(maskName('👨‍👩‍👧x'), '👨‍👩‍👧*');
});

test('maskEmail handles normal, short, missing and malformed emails', () => {
  assert.equal(maskEmail('abcdef@gmail.com'), 'ab***@gmail.com');
  assert.equal(maskEmail('ab@gmail.com'), 'a***@gmail.com');
  assert.equal(maskEmail('a@gmail.com'), '***@gmail.com');
  assert.equal(maskEmail('@gmail.com'), '***@gmail.com');
  assert.equal(maskEmail('noatsign'), 'no***');
  assert.equal(maskEmail('名字很长@例子.cn'), '名字***@例子.cn');
  assert.equal(maskEmail('weird@name@x.com'), 'we***@x.com');
  assert.equal(maskEmail(''), null);
  assert.equal(maskEmail('   '), null);
  assert.equal(maskEmail(null), null);
  assert.equal(maskEmail(undefined), null);
});

test('deriveStatus follows the contract order', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const fut = '2026-12-01T01:00:00Z';
  const past = '2026-11-30T23:00:00Z';
  const s = (o: Record<string, unknown>) => deriveStatus(account(1, o) as never, now);
  assert.deepEqual(s({ status: 'error', rate_limit_reset_at: fut }), { status: 'error', until: null });
  assert.deepEqual(s({ status: 'inactive' }), { status: 'disabled', until: null });
  assert.deepEqual(s({ temp_unschedulable_until: fut, rate_limit_reset_at: fut }), { status: 'temp_unschedulable', until: fut });
  assert.deepEqual(s({ rate_limit_reset_at: fut, overload_until: fut }), { status: 'rate_limited', until: fut });
  assert.deepEqual(s({ overload_until: fut, schedulable: false }), { status: 'overloaded', until: fut });
  assert.deepEqual(s({ rate_limit_reset_at: past, schedulable: false }), { status: 'paused', until: null });
  assert.deepEqual(s({ rate_limit_reset_at: 'garbage' }), { status: 'active', until: null });
  assert.deepEqual(s({}), { status: 'active', until: null });
});

test('mergeAccount picks email fallback, usage windows and capacity', () => {
  const a = account(7, { credentials: {}, extra: { email: 'x@y.z' }, concurrency: 3 });
  const usage = {
    five_hour: { utilization: 42.5, resets_at: '2026-12-01T05:00:00Z', window_stats: { requests: 1 } },
    seven_day: { utilization: 0, utilization_unknown: true, resets_at: null },
    gemini_pro_daily: { utilization: 1 },
  };
  const m = mergeAccount(a as never, usage, new Map([[7, 2]]), Date.now());
  assert.equal(m.email, 'x@y.z');
  assert.deepEqual(m.capacity, { current: 2, max: 3 });
  assert.deepEqual(m.usage, {
    five_hour: { utilization: 42.5, resets_at: '2026-12-01T05:00:00Z' },
    seven_day: { utilization: null, resets_at: null },
  });
  const bare = mergeAccount(account(8, { credentials: null }) as never, undefined, null, Date.now());
  assert.equal(bare.email, null);
  assert.equal(bare.usage, null);
  assert.equal(bare.capacity.current, null);
  // Anthropic OAuth accounts keep the address under `email_address`.
  const claude = (o: Record<string, unknown>) => mergeAccount(account(9, { credentials: {}, ...o }) as never, undefined, null, Date.now()).email;
  assert.equal(claude({ extra: { email_address: 'c@claude.test' } }), 'c@claude.test');
  assert.equal(claude({ credentials: { email_address: 'd@claude.test' }, extra: {} }), 'd@claude.test');
});

test('settled drops a temporary state whose end time has passed', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const row = (o: Record<string, unknown>) =>
    ({ ...mergeAccount(account(1) as never, undefined, null, now), ...o }) as ReturnType<typeof mergeAccount>;
  const limited = row({ status: 'rate_limited', status_until: '2026-12-01T00:10:00Z' });
  assert.equal(settled(limited, now), limited, 'still limited: untouched');
  const later = now + 11 * 60_000;
  assert.deepEqual([settled(limited, later).status, settled(limited, later).status_until], ['active', null]);
  assert.equal(settled(row({ status: 'overloaded', status_until: '2026-12-01T00:10:00Z', schedulable: false }), later).status, 'paused');
  const broken = row({ status: 'error' });
  assert.equal(settled(broken, later), broken, 'states without an end time never change');
});

test('session sign/verify, expiry and tampering', async () => {
  const secret = 'k'.repeat(40);
  const now = Date.now();
  const s = { sid: 'abc', uid: 3, email: 'a@b.c', role: 'admin' as const, exp: Math.floor(now / 1000) + 60 };
  const tok = await signSession(secret, s);
  assert.deepEqual(await verifySession(secret, tok, now), s);
  assert.equal(await verifySession(secret, tok, now + 61_000), null, 'expired');
  assert.equal(await verifySession('x'.repeat(40), tok, now), null, 'wrong secret');
  const [payload, sig] = tok.split('.');
  const forged = Buffer.from(JSON.stringify({ ...s, role: 'admin', uid: 4 })).toString('base64url');
  assert.equal(await verifySession(secret, `${forged}.${sig}`, now), null, 'payload swap');
  const flipped = sig.slice(0, -2) + (sig.at(-2) === 'A' ? 'B' : 'A') + sig.at(-1);
  assert.equal(await verifySession(secret, `${payload}.${flipped}`, now), null, 'sig flip');
  assert.equal(await verifySession(secret, 'garbage', now), null);
  assert.equal(await verifySession(secret, `${payload}.${sig}.x`, now), null);
});

test('originAllowed only allows local origins for a local APP_ORIGIN', () => {
  assert.ok(originAllowed(null, 'https://ext.max20.cc'));
  assert.ok(originAllowed('https://ext.max20.cc', 'https://ext.max20.cc'));
  assert.ok(!originAllowed('https://evil.test', 'https://ext.max20.cc'));
  assert.ok(!originAllowed('http://localhost:8795', 'https://ext.max20.cc'));
  assert.ok(originAllowed('http://localhost:5173', 'http://localhost:8795'));
  assert.ok(originAllowed('http://127.0.0.1:8795', 'http://localhost:8795'));
  assert.ok(!originAllowed('http://localhost.evil.test', 'http://localhost:8795'));
  assert.ok(originAllowed('https://ext.max20.cc', 'http://localhost:8795', 'https://ext.max20.cc'));
  assert.ok(!originAllowed('https://evil.test', 'https://ext.max20.cc', 'https://ext.max20.cc'));
});

test('clientKey keys IPv6 by /64 and leaves IPv4 alone', () => {
  assert.equal(clientKey('198.51.100.7'), '198.51.100.7');
  assert.equal(clientKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:DB8:1:2::9'), '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:db8:0001:0002:ffff::1'), '2001:db8:1:2::/64');
  assert.equal(clientKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(clientKey('::1'), '0:0:0:0::/64');
  assert.equal(clientKey('::ffff:192.0.2.1'), '192.0.2.1');
  assert.equal(clientKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(clientKey(''), 'unknown');
});
