// The proxy a new account is to use, as the person adding the account writes it:
//
//   protocol://[username[:password]@]host:port
//
// The gateway will connect to that address, so it is checked here first: the shape, and that the
// host is not obviously the gateway's own machine or network. The string holds a password. It is
// parsed here, handed to the gateway and forgotten: nothing in this file logs it or keeps it.

export type ProxySpec = {
  protocol: string; // http | https | socks5 | socks5h
  host: string; // lower case; an IPv6 address without its brackets
  port: number;
  username: string; // '' when there are no credentials
  password: string;
};
export type ProxyProblem = 'format' | 'internal';

const PROTOCOLS = new Set(['http', 'https', 'socks5', 'socks5h']);
const MAX_LENGTH = 1024;
const MAX_CREDENTIAL_LENGTH = 256;
const MAX_HOSTNAME_LENGTH = 253;
const INTERNAL_SUFFIXES = new Set(['localhost', 'local', 'internal']);

function decode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

// Only the one plain way of writing an address: four decimal numbers, no leading zeros. The
// other ways some resolvers accept ("127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1") could
// name an internal address without looking like one.
function parseIpv4(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return m.slice(1).some((o) => o.length > 1 && o.startsWith('0')) || octets.some((o) => o > 255) ? null : octets;
}

function internalIpv4([a, b]: number[]): boolean {
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64/10
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) || // 172.16/12
    (a === 192 && b === 168) || // 192.168/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18/15
    a >= 224 // multicast and reserved (224/3)
  );
}

// The eight 16-bit groups of an IPv6 address, or null when the text is not one.
function parseIpv6(text: string): number[] | null {
  if (!/^[0-9a-f:.]+$/.test(text)) return null;
  let s = text;
  const tail: number[] = []; // a dotted IPv4 ending stands for the last two groups
  if (s.includes('.')) {
    const cut = s.lastIndexOf(':');
    const v4 = cut < 0 ? null : parseIpv4(s.slice(cut + 1));
    if (!v4) return null;
    tail.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
    s = s.slice(0, cut + 1);
    if (!s.endsWith('::')) s = s.slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string) => (part === '' ? [] : part.split(':'));
  const head = groups(halves[0]);
  const rest = halves.length === 2 ? groups(halves[1]) : [];
  if ([...head, ...rest].some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const given = head.length + rest.length + tail.length;
  if (halves.length === 2 ? given > 7 : given !== 8) return null;
  const hex = (g: string) => parseInt(g, 16);
  return [...head.map(hex), ...Array(8 - given).fill(0), ...rest.map(hex), ...tail];
}

function internalIpv6(g: number[]): boolean {
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  // ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d: judged by the IPv4 address inside. The second
  // form also covers "::" (unspecified) and "::1" (loopback), which are 0.0.0.0 and 0.0.0.1.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return internalIpv4([g[6] >> 8, g[6] & 0xff]);
  return false;
}

// A host that is not in brackets: a name, or an IPv4 address.
function hostProblem(host: string): ProxyProblem | null {
  if (!host || host.length > MAX_HOSTNAME_LENGTH) return 'format';
  const labels = host.split('.');
  // Letters, digits and hyphens; no empty label, so no leading, doubled or trailing dot either
  // ("name.internal." would otherwise slip past the check on how a name ends).
  if (labels.some((l) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return 'format';
  const last = labels[labels.length - 1];
  if (/^(\d+|0x[0-9a-f]*)$/.test(last)) {
    // Ends in a number: meant as an IPv4 address, which must then be a plain one.
    const v4 = parseIpv4(host);
    if (!v4) return 'format';
    return internalIpv4(v4) ? 'internal' : null;
  }
  // A name without a dot ("localhost", "redis") can only be something next to the gateway.
  if (labels.length === 1 || INTERNAL_SUFFIXES.has(last)) return 'internal';
  return null;
}

export function parseProxy(input: string): ProxySpec | ProxyProblem {
  const s = input.trim();
  if (!s || s.length > MAX_LENGTH || /[\s\u0000-\u001f\u007f]/.test(s)) return 'format';
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
  if (!scheme || !PROTOCOLS.has(scheme[1].toLowerCase())) return 'format';
  const rest = s.slice(scheme[0].length);

  // The last "@" ends the credentials, the first ":" in them ends the username.
  let username = '';
  let password = '';
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const credentials = rest.slice(0, at);
    const colon = credentials.indexOf(':');
    const user = decode(colon < 0 ? credentials : credentials.slice(0, colon));
    const pass = decode(colon < 0 ? '' : credentials.slice(colon + 1));
    if (!user || pass === null || user.length > MAX_CREDENTIAL_LENGTH || pass.length > MAX_CREDENTIAL_LENGTH) return 'format';
    username = user;
    password = pass;
  }

  // host:port and nothing after it: no path, query or fragment.
  const m = /^(?:\[([^[\]]*)\]|([^:[\]/?#]*)):(\d{1,5})$/.exec(rest.slice(at + 1));
  if (!m) return 'format';
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return 'format';
  const host = (m[1] ?? m[2]).toLowerCase();
  if (m[1] !== undefined) {
    const groups = parseIpv6(host);
    if (!groups) return 'format';
    if (internalIpv6(groups)) return 'internal';
  } else {
    const problem = hostProblem(host);
    if (problem) return problem;
  }
  return { protocol: scheme[1].toLowerCase(), host, port, username, password };
}

const hostInUrl = (p: ProxySpec) => (p.host.includes(':') ? `[${p.host}]` : p.host);

// The proxy without its credentials, for the audit log.
export const proxyLabel = (p: ProxySpec) => `${p.protocol}://${hostInUrl(p)}:${p.port}`;

// The name a proxy created from here gets on the gateway.
export const proxyName = (p: ProxySpec) => `ext-${hostInUrl(p)}:${p.port}`.slice(0, 64);

// Whether a proxy the gateway already has is this very one, credentials included.
export function sameProxy(existing: { protocol?: unknown; host?: unknown; port?: unknown; username?: unknown; password?: unknown }, p: ProxySpec): boolean {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return (
    text(existing.protocol).toLowerCase() === p.protocol &&
    text(existing.host).replace(/^\[|\]$/g, '').toLowerCase() === p.host &&
    Number(existing.port) === p.port &&
    text(existing.username) === p.username &&
    text(existing.password) === p.password
  );
}
