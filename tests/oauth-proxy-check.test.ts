// A proxy is tried by the gateway before it is relied on: on request (proxy-test), and always
// before a link is made. What the gateway says about a failure is not passed on as it is, and a
// proxy record created only to be tested does not stay behind when the test fails.

import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { proxyFailureReason, proxyTestResult } from '../src/oauth.ts';
import {
  GW_LINK,
  GW_PROXIES,
  GW_PROXY_LIST,
  MSG_PROXY_FORMAT,
  MSG_PROXY_INTERNAL,
  MSG_START_FAILED,
  MSG_TOO_MANY_STARTS,
  MSG_TOO_MANY_TESTS,
  PROXY_TEST,
  gwProxy,
  gwProxyTest,
  holdCalls,
  msgProxyTestFailed,
  until,
  within,
  world,
} from './oauth-world.ts';

// Every check says what it checks, and a test that waits for something that never comes fails
// after a while instead of hanging the run.
const test = (name: string, fn: () => Promise<void> | void) => nodeTest(name, { timeout: 20_000 }, fn);
const same = (actual: unknown, expected: unknown, what: string) => assert.deepEqual(actual, expected, what);
const yes = (condition: unknown, what: string) => assert.ok(condition, what);

const PROXY = 'socks5://px-user:px-pw-SECRET@Proxy.Example.net:1080';
const LABEL = 'socks5://proxy.example.net:1080';
const WORKS = { ok: true, latency_ms: 123, ip: '203.0.113.77', country: 'Japan', region: 'Tokyo', city: 'Tokyo' };
type World = ReturnType<typeof world>;
const tested = (t: World) => t.gw.calls.filter((c) => c.method === 'POST' && /\/proxies\/\d+\/test$/.test(c.path)).map((c) => c.path);
const deleted = (t: World) => t.gw.calls.filter((c) => c.method === 'DELETE').map((c) => c.path);
const attempts = (t: World, uid: number) => t.rows('SELECT COUNT(*) AS n FROM oauth_start_attempts WHERE uid = ?', uid)[0].n;
// The gateway's free text about a failed test; like a careless upstream it quotes everything it was given.
const fails = (text: string) => (p: Record<string, unknown>) => ({
  success: false,
  message: `proxy ${p.protocol}://${p.username}:${p.password}@${p.host}:${p.port} failed: ${text}`,
});
const existing = { id: 41, name: 'there before', protocol: 'socks5', host: 'proxy.example.net', port: 1080, username: 'px-user', password: 'px-pw-SECRET', status: 'active' };

const REASONS: [string, string][] = [
  ['dial tcp 203.0.113.9:1080: i/o timeout', '连接超时'],
  ['context deadline exceeded (Client.Timeout exceeded while awaiting headers)', '连接超时'],
  ['Get "https://ip.example/": net/http: request timed out', '连接超时'],
  ['代理连接超时', '连接超时'],
  ['dial tcp 203.0.113.9:1080: connect: connection refused', '连接被拒绝'],
  ['socks connect tcp 203.0.113.9:1080->ip.example:443: username/password authentication failed', '用户名或密码不对'],
  ['proxyconnect tcp: Proxy Authentication Required', '用户名或密码不对'],
  ['unexpected status 407', '用户名或密码不对'],
  ['dial tcp: lookup proxy.example.net: no such host', '主机名解析失败'],
  ['getaddrinfo ENOTFOUND proxy.example.net', '主机名解析失败'],
  ['unexpected EOF', '代理不可用'],
  ['', '代理不可用'],
];

test('what the gateway says about a proxy test is turned into our own words', () => {
  for (const [text, reason] of REASONS) same(proxyFailureReason(text), reason, `"${text}"`);
  for (const odd of [undefined, null, 5, {}, ['timeout']]) same(proxyFailureReason(odd), '代理不可用', `a message that is no text: ${JSON.stringify(odd)}`);

  // A success: latency, exit address and place, each only when it is what it should be.
  const works = { success: true, message: 'Proxy is working', latency_ms: 123.4, ip_address: '203.0.113.77', city: 'Tokyo', region: 'Tokyo', country: 'Japan', country_code: 'JP' };
  same(proxyTestResult(works), WORKS, 'a plain success, without the gateway\'s message and country code');
  same(proxyTestResult({ success: true, ip_address: '2001:db8::7' }), { ok: true, ip: '2001:db8::7' }, 'only what is there');
  same(
    proxyTestResult({ success: true, latency_ms: -1, ip_address: 'px-user:px-pw-SECRET@203.0.113.77', city: 'see http://evil.example/', region: 'a@b', country: 'x'.repeat(65) }),
    { ok: true },
    'values that are not what they should be are left out',
  );
  same(proxyTestResult({ success: true, latency_ms: '12', ip_address: 7, city: ' Tōkyō ', region: '', country: null }), { ok: true, city: 'Tōkyō' }, 'wrong types are left out, names are trimmed');
  // Anything but `success: true` is a failure, and carries nothing but the reason.
  same(proxyTestResult({ success: false, message: 'connection refused', latency_ms: 5, ip_address: '203.0.113.77' }), { ok: false, reason: '连接被拒绝' }, 'a failure');
  same(proxyTestResult({ success: 'true', message: 'i/o timeout' }), { ok: false, reason: '连接超时' }, 'success must be the boolean');
  same(proxyTestResult({}), { ok: false, reason: '代理不可用' }, 'an empty answer');
});

test('proxy-test: the proxy is found or created on the gateway, tested there, and the result returned in our words', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member();

  const first = await t.proxyTest(admin, ` ${PROXY} `);
  same([first.status, first.body], [200, WORKS], 'a proxy that works');
  same(t.gwCalls('GET', GW_PROXY_LIST).length, 1, 'the gateway\'s proxies were read');
  same(t.gwCalls('POST', GW_PROXIES).map((c) => (c.body as { name: string }).name), ['ext-proxy.example.net:1080'], 'it was new, so it was created');
  same(tested(t), [gwProxyTest(500)], 'and tested by the gateway');
  same(t.gwCalls('POST', gwProxyTest(500))[0].body, undefined, 'the test call has no body');
  same(deleted(t), [], 'a proxy that works is kept');
  same(t.gw.proxies.map((p) => p.id), [500], 'it is on the gateway');
  same(t.audits('oauth.proxy_test'), [{ actor: 'boss@example.com', proxy: LABEL, ok: true }], 'the audit row: where the proxy is, not how to log in');
  same(t.gwCalls('POST', GW_LINK).length, 0, 'no link is made');
  same(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 0, 'and no flow');

  // Again, by a member: the same record, nothing created.
  const again = await t.proxyTest(m.cookie, PROXY);
  same([again.status, again.body], [200, WORKS], 'the member\'s test');
  same([t.gwCalls('POST', GW_PROXIES).length, tested(t)], [1, [gwProxyTest(500), gwProxyTest(500)]], 'found, not created a second time');
  same(t.audits('oauth.proxy_test').map((a) => a.actor), ['boss@example.com', 'member@example.com'], 'both are audited');
});

test('proxy-test: each kind of failure gets its reason, and the gateway\'s own text goes nowhere', async () => {
  const t = world();
  const admin = await t.admin();
  t.gw.proxies = [{ ...existing }];
  for (const [text, reason] of REASONS) {
    t.gw.proxyTest = fails(text);
    const r = await t.proxyTest(admin, PROXY);
    same([r.status, r.body], [200, { ok: false, reason }], `"${text}"`);
  }
  same(t.audits('oauth.proxy_test').at(-1), { actor: 'boss@example.com', proxy: LABEL, ok: false }, 'a failed test is audited as that');
  yes(!JSON.stringify(t.rows('SELECT * FROM audit_log')).includes('px-'), 'nothing of the credentials is in the audit log');
  // The record was there before, so it is not this call's to remove.
  same(deleted(t), [], 'a proxy record that was there before is never deleted');
  same(t.gw.proxies.length, 1, 'it is still there');
});

test('proxy-test: a record created only for a test that fails is deleted again', async () => {
  const t = world();
  const admin = await t.admin();
  t.gw.proxyTest = fails('connection refused');
  const r = await t.proxyTest(admin, PROXY);
  same([r.status, r.body], [200, { ok: false, reason: '连接被拒绝' }], 'the test fails');
  same([t.gwCalls('POST', GW_PROXIES).length, deleted(t)], [1, [gwProxy(500)]], 'created, then deleted');
  same(t.gw.proxies, [], 'nothing is left on the gateway');

  // Best effort: the answer is the same when the gateway will not or cannot delete it.
  t.gw.accounts.push({ id: 77, name: 'uses the next proxy', platform: 'openai', type: 'apikey', proxy_id: 501 });
  same((await t.proxyTest(admin, PROXY)).body, { ok: false, reason: '连接被拒绝' }, 'the gateway refuses to delete a proxy an account uses');
  same(t.gw.proxies.map((p) => p.id), [501], 'so that one stays');
  t.gw.proxies = [];
  t.gw.failPath = gwProxy(502);
  same((await t.proxyTest(admin, PROXY)).body, { ok: false, reason: '连接被拒绝' }, 'the delete call does not get through');
  t.gw.failPath = null;

  // A start that found this record in the meantime counts on it: then it is left alone.
  const w = world();
  const boss = await w.admin();
  let late = false;
  w.gw.proxyTest = (p) => (late ? fails('i/o timeout')(p) : undefined); // works at first, fails for the slow one
  const slow = holdCalls(w.gw, (path) => path === gwProxyTest(500) && slow.waiting() === 0);
  const testing = w.proxyTest(boss, PROXY); // creates record 500; its test is slow
  await until(() => slow.waiting() === 1, 'the test call');
  const started = await within(w.start(boss, { template_account_id: 10, proxy: PROXY }), 'start');
  same(started.status, 200, 'a link was made meanwhile');
  same(w.flow(started.body.flow_id).proxy_id, 500, 'with the same record');
  late = true;
  slow.open();
  same((await testing).body, { ok: false, reason: '连接超时' }, 'the slow test fails');
  same(deleted(w), [], 'but the record is not deleted under the link that uses it');
  same(w.gw.proxies.map((p) => p.id), [500], 'it is still on the gateway');

  // The same when that start has not got its link yet: it found the record and is testing it too.
  const v = world();
  const chief = await v.admin();
  const gates: (() => void)[] = [];
  let failing = true;
  v.gw.proxyTest = (p) => (failing ? fails('connection refused')(p) : undefined);
  v.gw.hold = (path) => (path === gwProxyTest(500) ? new Promise<void>((open) => gates.push(open)) : undefined);
  const firstTest = v.proxyTest(chief, PROXY); // creates record 500 and waits for its test
  await until(() => gates.length === 1, 'the first test call');
  const starting = v.start(chief, { template_account_id: 10, proxy: PROXY }); // finds record 500 and waits for its own test
  await until(() => gates.length === 2, 'the second test call');
  gates[0]();
  same((await within(firstTest, 'the first test')).body, { ok: false, reason: '连接被拒绝' }, 'the first test fails');
  same([deleted(v), v.gw.proxies.map((p) => p.id)], [[], [500]], 'the record a start is busy with is not deleted');
  failing = false;
  gates[1]();
  const link = await within(starting, 'the start');
  same([link.status, v.flow(link.body.flow_id).proxy_id], [200, 500], 'and that start gets its link with it');
});

test('proxy-test: who may, what is accepted, and what the gateway failing means', async () => {
  // Like start: off without the key, not for a member without the permission, not without a session.
  const off = world({ oauth: false });
  same((await off.proxyTest(await off.admin(), PROXY)).status, 503, 'feature off');
  const t = world();
  const admin = await t.admin();
  const id = t.addMember('member@example.com');
  const plain = (await t.login('member@example.com', 'pw-member')).cookie;
  same((await t.proxyTest(plain, PROXY)).status, 403, 'a member without the permission');
  same((await t.proxyTest(undefined, PROXY)).status, 401, 'no session');
  t.allow(id, 10);
  const before = t.gw.calls.length;

  // The same checks as at start, before the gateway is asked. Here a proxy has to be named.
  for (const proxy of [undefined, null, 5, '', 'proxy.example.net:1080', 'ftp://proxy.example.net:21', 'http://proxy.example.net:8080/path']) {
    const r = proxy === undefined ? await t.call('POST', PROXY_TEST, { cookie: plain, body: {} }) : await t.proxyTest(plain, proxy);
    same([r.status, r.body], [400, { error: MSG_PROXY_FORMAT }], `not a proxy: ${JSON.stringify(proxy)}`);
  }
  for (const proxy of ['http://localhost:8080', 'socks5://user:pw@10.0.0.5:1080', 'http://[::1]:8080', 'http://redis:6379']) {
    const r = await t.proxyTest(admin, proxy);
    same([r.status, r.body], [400, { error: MSG_PROXY_INTERNAL }], `internal: ${proxy}`);
  }
  same([t.gw.calls.length, attempts(t, 1) + attempts(t, 2)], [before, 0], 'none of that reached the gateway or counted as an attempt');

  // The gateway failing is a 502, with the message a failed start has.
  const failed = { error: MSG_START_FAILED };
  t.gw.failPath = GW_PROXY_LIST;
  same([(await t.proxyTest(admin, PROXY)).status, (await t.proxyTest(admin, PROXY)).body], [502, failed], 'the proxy list cannot be read');
  t.gw.failPath = null;
  t.gw.proxyCreateStatus = 503;
  same((await t.proxyTest(admin, PROXY)).status, 502, 'the proxy cannot be created');
  t.gw.proxyCreateStatus = 422;
  same((await t.proxyTest(admin, PROXY)).body, { error: MSG_PROXY_FORMAT }, 'the gateway does not accept the proxy');
  t.gw.proxyCreateStatus = null;
  t.gw.failPath = gwProxyTest(500);
  const unreachable = await t.proxyTest(admin, PROXY);
  same([unreachable.status, unreachable.body], [502, failed], 'the test itself does not get through');
  t.gw.failPath = null;
  // Nothing is known about that proxy then, so its record is kept for the next try.
  same([t.gw.proxies.map((p) => p.id), deleted(t)], [[500], []], 'a test that could not be made deletes nothing');
  same(t.audits('oauth.proxy_test'), [], 'and none of these is audited as a test');
  same((await t.proxyTest(admin, PROXY)).body, WORKS, 'the next try finds it and works');
});

test('starts and proxy tests share one budget of 60 attempts per user per hour', async () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  let now = t0;
  const t = world({ now: () => now });
  const m = await t.member('member@example.com', 'pw-member', 99); // starts fail: the template does not exist
  const admin = await t.admin();
  for (let i = 0; i < 40; i++) same((await t.start(m.cookie, { proxy: PROXY })).status, 409, `start ${i + 1}`);
  for (let i = 0; i < 20; i++) same((await t.proxyTest(m.cookie, PROXY)).body, WORKS, `test ${i + 1}`);
  same(attempts(t, 2), 60, 'sixty attempts');

  const calls = t.gw.calls.length;
  const noTest = await t.proxyTest(m.cookie, PROXY);
  same([noTest.status, noTest.body], [429, { error: MSG_TOO_MANY_TESTS }], 'the 61st: a test');
  const noStart = await t.start(m.cookie, { proxy: PROXY });
  same([noStart.status, noStart.body], [429, { error: MSG_TOO_MANY_STARTS }], 'the 61st: a start');
  same([t.gw.calls.length, attempts(t, 2)], [calls, 60], 'refused without asking the gateway, and without counting');
  same((await t.proxyTest(admin, PROXY)).status, 200, 'per user: somebody else is not affected');

  // Rolling: an hour after the first attempt there is room again.
  now = t0 + 3600_000;
  same((await t.proxyTest(m.cookie, PROXY)).status, 200, 'an hour later');
});

test('start tests the proxy before it makes a link; a proxy that fails the test leaves nothing behind', async () => {
  for (const who of ['admin', 'member'] as const) {
    const t = world();
    const cookie = who === 'admin' ? await t.admin() : (await t.member()).cookie;
    const uid = who === 'admin' ? 1 : 2;
    const start = (proxy: string | null = PROXY) => t.start(cookie, { template_account_id: 10, proxy });

    // The test fails for a proxy this start had to create.
    t.gw.proxyTest = fails('connection refused');
    const refused = await start();
    same([refused.status, refused.body], [400, { error: msgProxyTestFailed('连接被拒绝') }], `${who}: refused with the reason`);
    same(t.gwCalls('POST', GW_LINK).length, 0, `${who}: no link was asked for`);
    same(t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, 0, `${who}: the slot was given back`);
    same([deleted(t), t.gw.proxies], [[gwProxy(500)], []], `${who}: the proxy record it created is gone again`);
    same([t.audits('oauth.start'), (await t.pending(cookie)).body], [[], { flows: [] }], `${who}: nothing started, nothing pending`);
    same(attempts(t, uid), 1, `${who}: it counts as an attempt`);
    yes(!JSON.stringify([t.rows('SELECT * FROM audit_log'), refused.body]).includes('px-'), `${who}: no credentials in the answer or the audit log`);

    // The same for a record that was there before, except that it is not deleted.
    t.gw.proxies = [{ ...existing }];
    t.gw.proxyTest = fails('i/o timeout');
    same((await start()).body, { error: msgProxyTestFailed('连接超时') }, `${who}: an existing proxy that fails`);
    same([deleted(t).length, t.gw.proxies.length], [1, 1], `${who}: is left alone`);

    // The test itself not getting through is the gateway's failure, not the proxy's.
    t.gw.failPath = gwProxyTest(41);
    const unreachable = await start();
    same([unreachable.status, unreachable.body], [502, { error: MSG_START_FAILED }], `${who}: the test cannot be made`);
    t.gw.failPath = null;
    same([t.gwCalls('POST', GW_LINK).length, t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n], [0, 0], `${who}: still no link and no slot`);

    // A proxy that passes: tested once, before the link is asked for.
    t.gw.proxyTest = null;
    const from = t.gw.calls.length;
    const ok = await start();
    same(ok.status, 200, `${who}: a link`);
    const order = t.gw.calls.slice(from).map((c) => `${c.method} ${c.path}`).filter((c) => /proxies|generate-auth-url/.test(c));
    same(order, [`GET ${GW_PROXY_LIST}`, `POST ${gwProxyTest(41)}`, `POST ${GW_LINK}`], `${who}: list, test, then the link`);
    same(t.flow(ok.body.flow_id).proxy_id, 41, `${who}: the tested proxy is the flow's`);

    // No proxy, no test.
    const tests = tested(t).length;
    same((await start(null)).status, 200, `${who}: a link without a proxy`);
    same(tested(t).length, tests, `${who}: nothing was tested for it`);
  }
});
