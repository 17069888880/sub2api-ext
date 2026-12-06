// Recognising a pasted proxy, checking the parts, and building the one form the server takes.
// Pure functions, no DOM: the dialog (views/add-account.js) does the showing.

export const PROTOCOLS = ['socks5', 'socks5h', 'http', 'https'];
const ALIASES = { socks: 'socks5' };

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6_BRACKETED = /^\[[0-9a-f.%]*:[0-9a-f:.%]*\]$/i;
// Letters, digits, "-", "_" in dot-separated labels, with at least one letter: "1080" or "1.2" are not hosts.
const HOSTNAME = /^(?=.*[a-z])[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*\.?$/i;
const QUOTES = '"\'`“”‘’「」';

const portOk = (s) => /^\d{1,5}$/.test(s) && Number(s) >= 1 && Number(s) <= 65535;
const hostOk = (s) => s.length <= 255 && (IPV4.test(s) || IPV6_BRACKETED.test(s) || HOSTNAME.test(s));
/** "Looks like a host" for telling host:port:user:pass from user:pass:host:port: has a dot, is an IP, or is bracketed. */
const hostLike = (s) => s.includes('.') || s.startsWith('[');

/** "host:port" (or "[v6]:port") → { host, port }, or null when it is not one. */
function hostPort(s) {
  const i = s.lastIndexOf(':');
  if (i <= 0) return null;
  const host = s.slice(0, i);
  const port = s.slice(i + 1);
  return hostOk(host) && portOk(port) ? { host, port } : null;
}

/** "user[:password]" → the two parts; the password is everything after the first colon. */
function userPass(s, decode) {
  const i = s.indexOf(':');
  let username = i === -1 ? s : s.slice(0, i);
  let password = i === -1 ? '' : s.slice(i + 1);
  if (decode) {
    // Written as a URL (protocol://user:pass@…), so "%40" means "@". A stray "%" is left as it is.
    try { username = decodeURIComponent(username); } catch { /* keep as typed */ }
    try { password = decodeURIComponent(password); } catch { /* keep as typed */ }
  }
  return { username, password };
}

/**
 * Cuts s at single colons (empty parts kept), or at runs of the given separator characters.
 * A part that starts with "[" runs to its "]", so the colons of an IPv6 host do not split it.
 */
function split(s, seps, runs) {
  const isSep = (c) => seps.includes(c) || (seps.includes(' ') && /\s/.test(c));
  const out = [];
  let i = 0;
  for (;;) {
    let j = i;
    if (s[j] === '[') {
      const close = s.indexOf(']', j);
      if (close !== -1) j = close + 1;
    }
    while (j < s.length && !isSep(s[j])) j += 1;
    out.push({ text: s.slice(i, j), start: i, end: j });
    if (j >= s.length) return out;
    j += 1;
    if (runs) while (j < s.length && isSep(s[j])) j += 1;
    if (runs && j >= s.length) return out; // separators at the very end: nothing follows
    i = j;
  }
}

/** The readings of a separated list: host port [user] | host port user pass… | user pass… host port. */
function fromParts(s, parts) {
  const n = parts.length;
  if (n === 2 || n === 3) {
    return hostOk(parts[0].text) && portOk(parts[1].text)
      ? { host: parts[0].text, port: parts[1].text, username: n === 3 ? parts[2].text : '', password: '' }
      : null;
  }
  if (n < 4) return null;
  // A password may contain the separator: it is the rest of the text (host first) or the middle of it (host last).
  const first = hostOk(parts[0].text) && portOk(parts[1].text)
    ? { host: parts[0].text, port: parts[1].text, username: parts[2].text, password: s.slice(parts[3].start, parts[n - 1].end) }
    : null;
  const last = hostOk(parts[n - 2].text) && portOk(parts[n - 1].text)
    ? { host: parts[n - 2].text, port: parts[n - 1].text, username: parts[0].text, password: s.slice(parts[1].start, parts[n - 3].end) }
    : null;
  if (first && last) return hostLike(last.host) && !hostLike(first.host) ? last : first;
  return first || last;
}

/** What is left after the protocol: with "@", or as a list separated by colons, spaces, tabs, commas or "|". */
function parseRest(s, isUrl) {
  if (s.includes('@')) {
    // user:pass@host:port — the last "@" separates, so the password may contain one
    const a = s.lastIndexOf('@');
    const hpA = hostPort(s.slice(a + 1));
    const std = hpA ? { ...hpA, ...userPass(s.slice(0, a), isUrl) } : null;
    // host:port@user:pass — the first "@" separates
    const b = s.indexOf('@');
    const hpB = hostPort(s.slice(0, b));
    const rev = hpB ? { ...hpB, ...userPass(s.slice(b + 1), false) } : null;
    if (std && rev) return hostLike(rev.host) && !hostLike(std.host) ? rev : std;
    if (std || rev) return std || rev;
    // neither: the "@" belongs to a password in one of the list forms below
  }
  if (/[\s,|]/.test(s)) {
    return fromParts(s, split(s, ' ,|', true)) || fromParts(s, split(s, ' ,|:', true));
  }
  return fromParts(s, split(s, ':', false));
}

/**
 * Recognises a proxy written in one of the usual ways. Returns
 * { protocol, scheme, host, port, username, password } or null when the text is not recognised.
 * protocol is one of PROTOCOLS, or null when the text names none (or one that is not supported:
 * then scheme holds what was written).
 */
export function parseProxy(text) {
  let s = String(text ?? '').trim();
  while (s.length >= 2 && QUOTES.includes(s[0]) && QUOTES.includes(s[s.length - 1])) s = s.slice(1, -1).trim();
  s = s.replace(/\/+$/, '');
  if (!s) return null;
  let protocol = null;
  let scheme = null;
  const m = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/is.exec(s);
  if (m) {
    scheme = m[1].toLowerCase();
    scheme = ALIASES[scheme] || scheme;
    if (PROTOCOLS.includes(scheme)) { protocol = scheme; scheme = null; }
    s = m[2].trim();
  }
  const rest = parseRest(s, Boolean(m));
  return rest ? { protocol, scheme, ...rest } : null;
}

/** What is wrong with the parts as entered: { field: 'all' | 'host' | 'port', message }, or null when they can be sent. */
export function proxyProblem({ protocol, host, port, username, password }) {
  if (!host && !port && !username && !password) return { field: 'all', message: '请填写代理，或选择「不使用代理」。' };
  if (!host) return { field: 'host', message: '请填写代理的主机（域名或 IP）' };
  const bare = host.replace(/^\[(.*)\]$/, '$1');
  // A colon is only right inside an IPv6 address, which has at least two of them ("1.2.3.4:1080" is host and port).
  if (/[\s/@?#[\]]/.test(bare) || (bare.includes(':') && !(bare.split(':').length > 2 && /^[0-9a-f:.%]+$/i.test(bare)))) {
    return { field: 'host', message: '主机只填域名或 IP，不要带协议、端口或其他内容' };
  }
  if (!portOk(port)) return { field: 'port', message: '端口要填 1 到 65535 之间的数字' };
  if (!PROTOCOLS.includes(protocol)) return { field: 'protocol', message: '请选择协议' };
  return null;
}

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** protocol://[user[:password]@]host:port with user and password percent-encoded and an IPv6 host in brackets. */
export function buildProxy({ protocol, host, port, username = '', password = '' }) {
  const bare = host.replace(/^\[(.*)\]$/, '$1');
  const h = bare.includes(':') ? `[${bare}]` : bare;
  const auth = username || password ? `${enc(username)}${password ? `:${enc(password)}` : ''}@` : '';
  return `${protocol}://${auth}${h}:${Number(port)}`;
}

/** One line for the answer of a proxy test: { ok, latency_ms?, ip?, country?, region?, city?, reason? }. */
export function describeProxyTest(r) {
  if (!r || r.ok !== true) return `不可用：${(r && typeof r.reason === 'string' && r.reason) || '代理不可用'}`;
  const place = [r.country, r.region, r.city].filter((x, i, all) => typeof x === 'string' && x && all.indexOf(x) === i).join('/');
  const out = ['可用'];
  if (typeof r.ip === 'string' && r.ip) out.push(`出口 IP ${r.ip}`);
  if (place) out.push(place);
  if (Number.isFinite(r.latency_ms)) out.push(`延迟 ${Math.round(r.latency_ms)} ms`);
  return out.join(' · ');
}
