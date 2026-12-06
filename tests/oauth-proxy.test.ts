// The proxy of a new account: it is named by whoever adds the account (or explicitly "none"),
// checked in the Worker, found or created on the gateway, and never taken from the template.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OAUTH_KEY } from './helpers.ts';
import { parseProxy, proxyLabel, proxyName, sameProxy, type ProxySpec } from '../src/proxy.ts';
import {
  CODE,
  GW_ACCOUNTS,
  GW_EXCHANGE,
  GW_LINK,
  GW_PROXIES,
  GW_PROXY_LIST,
  MSG_PROXY_FORMAT,
  MSG_PROXY_INTERNAL,
  MSG_PROXY_REQUIRED,
  MSG_TEMPLATE_GONE_MEMBER,
  MSG_TOO_MANY_STARTS,
  tokens,
  world,
} from './oauth-world.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const oauthCalls = (t: ReturnType<typeof world>) => t.gw.calls.filter((c) => c.headers.get('x-api-key') === OAUTH_KEY).length;
const proxyIdsSent = (t: ReturnType<typeof world>) =>
  t.gw.calls.filter((c) => [GW_LINK, GW_EXCHANGE, GW_ACCOUNTS].includes(c.path) && c.method === 'POST').map((c) => (c.body as { proxy_id?: number }).proxy_id);
const existing = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  name: `proxy-${id}`,
  protocol: 'socks5',
  host: 'proxy.example.net',
  port: 1080,
  username: 'user',
  password: 'pw-SECRET',
  status: 'active',
  ...over,
});

const BAD_FORMAT: unknown[] = [
  '',
  '   ',
  'proxy.example.net:8080', // no protocol
  '//proxy.example.net:8080',
  'ftp://proxy.example.net:21',
  'socks4://proxy.example.net:1080',
  'socks://proxy.example.net:1080',
  'http:/proxy.example.net:8080',
  'http://proxy.example.net', // no port
  'http://proxy.example.net:',
  'http://proxy.example.net:0',
  'http://proxy.example.net:65536',
  'http://proxy.example.net:99999',
  'http://proxy.example.net:080808',
  'http://proxy.example.net:80a',
  'http://proxy.example.net:-80',
  'http://proxy.example.net:8080/', // something after the port
  'http://proxy.example.net:8080/path',
  'http://proxy.example.net:8080?x=1',
  'http://proxy.example.net:8080#x',
  'http://:8080', // no host
  'http://@proxy.example.net:8080', // "@" without a user name
  'http://:pw@proxy.example.net:8080',
  'http://user:p%ZZ@proxy.example.net:8080', // not percent-encoding
  'http://user:p w@proxy.example.net:8080', // white space
  'http://user:pw@proxy.example.net:8080\nhttp://other.example.net:1',
  'http://pro xy.example.net:8080',
  'http://proxy_1.example.net:8080',
  'http://-proxy.example.net:8080',
  'http://proxy-.example.net:8080',
  'http://proxy..example.net:8080',
  'http://.proxy.example.net:8080',
  'http://proxy.example.net.:8080', // a trailing dot would slip past the check on how a name ends
  'http://db.internal.:8080',
  'http://prоxy.example.net:8080', // a Cyrillic "о"
  'http://127.1:8080', // the other ways of writing an IPv4 address
  'http://2130706433:8080',
  'http://0x7f000001:8080',
  'http://0x7f.0.0.1:8080',
  'http://0177.0.0.1:8080',
  'http://010.0.0.1:8080',
  'http://1.2.3:8080',
  'http://1.2.3.4.5:8080',
  'http://256.1.1.1:8080',
  'http://203.0.113.x:8080'.replace('x', '999'),
  'http://2001:db8::1:8080', // IPv6 without brackets
  'http://[2001:db8::1]', // ... or without a port
  'http://[2001:db8::zz]:8080',
  'http://[1:2:3:4:5:6:7:8:9]:8080',
  'http://[1:2:3:4:5:6:7]:8080',
  'http://[1::2::3]:8080',
  'http://[:::1]:8080',
  'http://[::1%eth0]:8080',
  'http://[fe80::1%25eth0]:8080',
  'http://[::ffff:1.2.3]:8080',
  'http://[]:8080',
  'http://[proxy.example.net]:8080',
  `http://${'a'.repeat(1010)}.example.net:8080`, // longer than 1024 in all
  `http://${'u'.repeat(257)}:pw@proxy.example.net:8080`,
  `http://user:${'p'.repeat(257)}@proxy.example.net:8080`,
  `http://${'a'.repeat(64)}.example.net:8080`, // a label of 64
  `http://${Array(51).fill('abcd').join('.')}.net:8080`, // a name of 258
  5,
  true,
  {},
  ['http://proxy.example.net:8080'],
];

const INTERNAL = [
  'http://localhost:8080',
  'http://LocalHost:8080',
  'http://app.localhost:8080',
  'http://printer.local:8080',
  'http://db.internal:8080',
  'http://Gateway.Corp.INTERNAL:8080',
  'http://redis:6379', // a name without a dot is something next to the gateway
  ...['0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254'].map((ip) => `socks5://user:pw@${ip}:1080`),
  ...['169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '198.19.255.255', '224.0.0.1', '239.1.2.3', '240.0.0.1', '255.255.255.255'].map((ip) => `http://${ip}:8080`),
  ...['::1', '::', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0000', 'fe80::1', 'FEBF::abcd', 'fc00::1', 'fdff:1:2:3:4:5:6:7'].map((ip) => `http://[${ip}]:8080`),
  ...['::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:7f00:1', '::FFFF:C0A8:101', '0:0:0:0:0:ffff:192.168.0.1', '::127.0.0.1', '::10.0.0.1'].map((ip) => `socks5h://[${ip}]:1080`),
];

const PUBLIC = [
  ...['9.255.255.255', '11.0.0.1', '100.63.255.255', '100.128.0.1', '126.255.255.255', '128.0.0.1', '169.253.1.1', '169.255.1.1'].map((ip) => `http://${ip}:8080`),
  ...['172.15.255.255', '172.32.0.1', '192.167.1.1', '192.169.1.1', '198.17.255.255', '198.20.0.1', '223.255.255.255', '203.0.113.9'].map((ip) => `http://${ip}:8080`),
  ...['2001:db8::1', '2606:4700:4700::1111', 'fe7f::1', 'fbff::1', 'fe00::1', '::ffff:8.8.8.8', '::ffff:808:808', '1:2:3:4:5:6:7:8', '1:2:3:4:5:6:9.9.9.9'].map((ip) => `http://[${ip}]:8080`),
  'http://local.example.net:8080',
  'http://internal.example.net:8080',
  'http://localhost.example.net:8080',
  'http://xn--fsq.example.net:8080',
  'http://1proxy.example-2.net:8080',
];

test('parseProxy: what a proxy looks like, and what it becomes', () => {
  const ok = (text: string) => {
    const p = parseProxy(text);
    assert.notEqual(typeof p, 'string', `${text} -> ${String(p)}`);
    return p as ProxySpec;
  };
  assert.deepEqual(ok('http://proxy.example.net:8080'), { protocol: 'http', host: 'proxy.example.net', port: 8080, username: '', password: '' });
  // Protocol and host in lower case; user name and password percent-decoded, otherwise as they are.
  assert.deepEqual(ok('  HTTPS://User%20A:P%40ss%3Aw%25rd@Proxy.Example.NET:443 '), { protocol: 'https', host: 'proxy.example.net', port: 443, username: 'User A', password: 'P@ss:w%rd' });
  assert.deepEqual(ok('socks5://user@203.0.113.9:1'), { protocol: 'socks5', host: '203.0.113.9', port: 1, username: 'user', password: '' });
  assert.deepEqual(ok('socks5h://user:pw@[2001:DB8::1]:65535'), { protocol: 'socks5h', host: '2001:db8::1', port: 65535, username: 'user', password: 'pw' });
  // The last "@" ends the credentials and the first ":" the user name, so a password may hold both.
  assert.deepEqual([ok('http://user:p@ss:w/rd?#@proxy.example.net:8080').username, ok('http://user:p@ss:w/rd?#@proxy.example.net:8080').password], ['user', 'p@ss:w/rd?#']);
  assert.deepEqual(ok(`http://${'u'.repeat(256)}:${'p'.repeat(256)}@${'a'.repeat(63)}.example.net:8080`).password.length, 256);

  for (const text of PUBLIC) ok(text);
  for (const bad of BAD_FORMAT) assert.equal(typeof bad === 'string' ? parseProxy(bad) : 'format', 'format', JSON.stringify(bad).slice(0, 80));
  for (const text of INTERNAL) assert.equal(parseProxy(text), 'internal', text);

  // How it is written down (audit log, name on the gateway): never with the credentials.
  const v6 = ok('socks5://user:pw-SECRET@[2001:db8::1]:1080');
  assert.deepEqual([proxyLabel(v6), proxyName(v6)], ['socks5://[2001:db8::1]:1080', 'ext-[2001:db8::1]:1080']);
  const long = ok(`http://user:pw-SECRET@${'a'.repeat(60)}.example.net:8080`);
  assert.deepEqual([proxyName(long), proxyName(long).length], [`ext-${'a'.repeat(60)}`, 64]);

  // The same proxy: protocol, host (in any case, with or without brackets), port, user name and password.
  const p = ok('socks5://user:pw-SECRET@proxy.example.net:1080');
  assert.equal(sameProxy(existing(1), p), true);
  assert.equal(sameProxy(existing(1, { host: 'PROXY.Example.Net', port: '1080', protocol: 'SOCKS5' }), p), true);
  for (const other of [{ protocol: 'socks5h' }, { host: 'proxy2.example.net' }, { port: 1081 }, { username: 'User' }, { password: 'pw-secret' }, { password: '' }, { password: null }]) {
    assert.equal(sameProxy(existing(1, other), p), false, JSON.stringify(other));
  }
  assert.equal(sameProxy(existing(1, { host: '[2001:DB8::1]', password: 'another' }), v6), false, 'another password');
  assert.equal(sameProxy(existing(1, { host: '[2001:DB8::1]' }), v6), true, 'brackets and case of the host do not matter');
  assert.equal(sameProxy(existing(1, { host: '2001:db8::1' }), v6), true, 'without brackets');
  assert.equal(sameProxy(existing(1, { username: null, password: undefined }), ok('socks5://proxy.example.net:1080')), true);
});

test('the proxy of a new account is the one named at start: all three gateway calls get its id, the template\'s is ignored', async () => {
  for (const who of ['admin', 'member'] as const) {
    const t = world(); // the template (account 10) has proxy 7
    const cookie = who === 'admin' ? await t.admin() : (await t.member()).cookie;
    const actor = who === 'admin' ? 'boss@example.com' : 'member@example.com';

    const s = await t.start(cookie, { template_account_id: 10, proxy: ' http://px-user:px-pw-SECRET@Proxy.Example.net:8080 ' });
    assert.equal(s.status, 200, who);
    assert.deepEqual(Object.keys(s.body).sort(), ['auth_url', 'expires_at', 'flow_id']);
    // The gateway did not have it: it is created there, with an idempotency key, and gets an id.
    assert.equal(t.gwCalls('GET', GW_PROXY_LIST).length, 1);
    const made = t.gwCalls('POST', GW_PROXIES);
    assert.deepEqual(made.map((c) => c.body), [
      { name: 'ext-proxy.example.net:8080', protocol: 'http', host: 'proxy.example.net', port: 8080, username: 'px-user', password: 'px-pw-SECRET' },
    ]);
    assert.match(made[0].headers.get('idempotency-key')!, UUID);
    assert.equal(made[0].headers.get('x-api-key'), OAUTH_KEY);
    // Only the id is kept; the audit row says where the proxy is, not how to log in to it.
    assert.equal(t.flow(s.body.flow_id).proxy_id, 500);
    assert.ok(!JSON.stringify(t.rows('SELECT * FROM oauth_flows')).includes('px-'), 'nothing of the proxy string is in D1');
    const audit = t.audits('oauth.start')[0];
    assert.deepEqual([audit.actor, audit.proxy, audit.proxy_id], [actor, 'http://proxy.example.net:8080', 500]);

    assert.equal((await t.finish(cookie, { flow_id: s.body.flow_id, code: CODE })).status, 200);
    assert.deepEqual(proxyIdsSent(t), [500, 500, 500], 'link, exchange and create');
    assert.equal(t.gw.accounts.at(-1)!.proxy_id, 500);
    assert.equal(t.gwCalls('POST', GW_PROXIES).length, 1, 'finish does not touch the proxies');

    // "None" is none, although the template has a proxy: no proxy is sent anywhere, none is looked up.
    t.gw.oauthCodes['code-2'] = tokens('uuid-2', 'two@claude.test', 2);
    const before = t.gw.calls.length;
    const none = await t.start(cookie, { template_account_id: 10, proxy: null });
    assert.equal(none.status, 200);
    assert.equal(t.flow(none.body.flow_id).proxy_id, null);
    assert.equal((await t.finish(cookie, { flow_id: none.body.flow_id, code: 'code-2' })).status, 200);
    const since = t.gw.calls.slice(before);
    assert.ok(since.every((c) => !c.path.includes('/proxies')), 'no proxy call');
    assert.ok(since.every((c) => !JSON.stringify(c.body ?? {}).includes('proxy_id')), 'no proxy_id in any call');
    assert.equal('proxy_id' in t.gw.accounts.at(-1)!, false);
    assert.deepEqual([t.audits('oauth.start')[1].proxy, t.audits('oauth.start')[1].proxy_id], ['none', null]);
  }
});

test('start without a proxy choice is refused, for admin and member, before anything is done', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member();
  const before = t.gw.calls.length;
  for (const [cookie, body] of [
    [admin, { template_account_id: 10 }],
    [admin, { template_account_id: 10, proxy: undefined }],
    [m.cookie, {}],
    [m.cookie, { template_account_id: 10 }],
  ] as const) {
    const r = await t.call('POST', '/api/oauth/anthropic/start', { cookie, body });
    assert.deepEqual([r.status, r.body], [400, { error: MSG_PROXY_REQUIRED }]);
  }
  // No body at all is not a choice either.
  assert.equal((await t.call('POST', '/api/oauth/anthropic/start', { cookie: m.cookie })).status, 400);
  assert.equal(t.gw.calls.length, before, 'the gateway was not asked');
  assert.deepEqual([t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, t.rows('SELECT COUNT(*) AS n FROM oauth_start_attempts')[0].n], [0, 0]);
  // Of a member's body only the proxy is read: the template stays the admin's choice.
  const s = await t.start(m.cookie, { template_account_id: 13, proxy: null });
  assert.deepEqual([s.status, t.flow(s.body.flow_id).template_account_id], [200, 10]);
});

test('a proxy that is not one, or that points into the gateway\'s own network, is refused without any gateway call', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member();
  const before = t.gw.calls.length;
  for (const [list, message] of [
    [BAD_FORMAT, MSG_PROXY_FORMAT],
    [INTERNAL, MSG_PROXY_INTERNAL],
  ] as const) {
    for (const [i, proxy] of list.entries()) {
      // Admins and members alike (alternating, to keep this quick).
      const r = i % 2 ? await t.start(m.cookie, { proxy }) : await t.start(admin, { template_account_id: 10, proxy });
      assert.deepEqual([r.status, r.body], [400, { error: message }], JSON.stringify(proxy).slice(0, 80));
    }
  }
  assert.equal(t.gw.calls.length, before, 'the gateway was not asked');
  assert.deepEqual([t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n, t.rows('SELECT COUNT(*) AS n FROM oauth_start_attempts')[0].n], [0, 0]);
});

test('an identical proxy on the gateway is used again; anything different makes a new one', async () => {
  const t = world();
  const admin = await t.admin();
  t.gw.proxies = [existing(41), existing(42, { username: '', password: '' }), existing(43, { host: '[2001:DB8::1]' })];
  const start = async (proxy: string) => {
    const r = await t.start(admin, { template_account_id: 10, proxy });
    assert.equal(r.status, 200, proxy.replace(/:[^:@/]*@/, ':...@'));
    return t.flow(r.body.flow_id).proxy_id as number;
  };
  const created = () => t.gwCalls('POST', GW_PROXIES).length;

  // The same in every part (the host in any case): the id the gateway already has, nothing created.
  assert.equal(await start('socks5://user:pw-SECRET@PROXY.example.net:1080'), 41);
  assert.equal(await start('socks5://proxy.example.net:1080'), 42);
  assert.equal(await start('socks5://user:pw-SECRET@[2001:db8::1]:1080'), 43);
  assert.equal(created(), 0);
  assert.deepEqual(t.gwCalls('POST', GW_LINK).map((c) => c.body), [{ proxy_id: 41 }, { proxy_id: 42 }, { proxy_id: 43 }]);

  // Another password, user name, port, protocol or host: each is a proxy of its own.
  const ids = [
    await start('socks5://user:pw-OTHER-SECRET@proxy.example.net:1080'),
    await start('socks5://User:pw-SECRET@proxy.example.net:1080'),
    await start('socks5://user:pw-SECRET@proxy.example.net:1081'),
    await start('socks5h://user:pw-SECRET@proxy.example.net:1080'),
    await start('socks5://user:pw-SECRET@proxy2.example.net:1080'),
  ];
  assert.deepEqual(ids, [500, 501, 502, 503, 504]);
  assert.equal(created(), 5);
  assert.equal(new Set(t.gwCalls('POST', GW_PROXIES).map((c) => c.headers.get('idempotency-key'))).size, 5, 'a key of its own each time');
  // A proxy made from here is found again like any other.
  assert.equal(await start('socks5://user:pw-OTHER-SECRET@proxy.example.net:1080'), 500);
  assert.equal(created(), 5);
});

test('gateway trouble over the proxy: no link, the slot is given back, and no proxy is made needlessly', async () => {
  const t = world();
  const admin = await t.admin();
  const m = await t.member();
  const proxy = 'http://user:pw-SECRET@proxy.example.net:8080';
  const start = () => t.start(admin, { template_account_id: 10, proxy });
  const slots = () => t.rows('SELECT COUNT(*) AS n FROM oauth_flows')[0].n;

  // The list of proxies cannot be read: nothing is created blindly.
  t.gw.failPath = GW_PROXY_LIST;
  const unlisted = await start();
  assert.deepEqual([unlisted.status, unlisted.body], [502, { error: '暂时无法生成授权链接，请稍后重试。' }]);
  assert.equal(t.gwCalls('POST', GW_PROXIES).length, 0);

  // The gateway does not take the proxy (a 4xx): told as a proxy that is not right.
  t.gw.failPath = null;
  t.gw.proxyCreateStatus = 422;
  const refused = await start();
  assert.deepEqual([refused.status, refused.body], [400, { error: MSG_PROXY_FORMAT }]);

  // The gateway fails (a 5xx, or no answer): the 502 of any failed start.
  t.gw.proxyCreateStatus = 503;
  assert.equal((await start()).status, 502);
  t.gw.proxyCreateStatus = null;
  t.gw.failPath = GW_PROXIES;
  assert.equal((await start()).status, 502);
  t.gw.failPath = null;

  assert.equal(t.gwCalls('POST', GW_LINK).length, 0, 'no link was asked for');
  assert.deepEqual([slots(), t.gw.proxies.length, t.audits('oauth.start').length], [0, 0, 0]);
  assert.equal(t.rows('SELECT COUNT(*) AS n FROM oauth_start_attempts WHERE uid = 1')[0].n, 4, 'each of them counts as an attempt');

  // A template that cannot be used: refused before a proxy is made.
  t.allow(m.id, 99);
  const noTemplate = await t.start(m.cookie, { proxy });
  assert.deepEqual([noTemplate.status, noTemplate.body], [409, { error: MSG_TEMPLATE_GONE_MEMBER }]);
  assert.equal(t.gwCalls('POST', GW_PROXIES).length, 3, 'only the three refused or failed attempts above');
  assert.equal(t.gw.proxies.length, 0);

  // Over the limit: the gateway is not asked about proxies at all.
  t.allow(m.id, 10);
  for (let i = 0; i < 10; i++) assert.equal((await t.start(m.cookie, { proxy })).status, 200, `link ${i + 1}`);
  assert.equal(t.gw.proxies.length, 1, 'ten links, one proxy');
  const calls = t.gw.calls.length;
  const blocked = await t.start(m.cookie, { proxy: 'http://user:pw-SECRET@another.example.net:8080' });
  assert.deepEqual([blocked.status, blocked.body], [429, { error: MSG_TOO_MANY_STARTS }]);
  assert.equal(t.gw.calls.length, calls);
  assert.ok(oauthCalls(t) > 0, 'the calls above were made with the OAuth key');
});
