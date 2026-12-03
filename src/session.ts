// Signed session cookie: base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload)).

export type Role = 'admin' | 'member';
// sid: random id of the server-side `sessions` row; exp: Unix seconds.
export type Session = { sid: string; uid: number; email: string; role: Role; exp: number };

export const COOKIE_NAME = 'ext_session';
// Admins are never re-checked against the gateway after login, so their sessions are kept short.
export const sessionTtlSeconds = (role: Role) => (role === 'admin' ? 2 * 60 * 60 : 12 * 60 * 60);

export function newSessionId(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(24)));
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(secret, key);
  }
  return key;
}

async function mac(secret: string, data: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data)));
}

// Compares every byte regardless of where the first difference is, so timing reveals nothing.
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function signSession(secret: string, s: Session): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(s)));
  return `${payload}.${b64url(await mac(secret, payload))}`;
}

export async function verifySession(secret: string, token: string, nowMs: number): Promise<Session | null> {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payload = token.slice(0, dot);
  const sig = fromB64url(token.slice(dot + 1));
  if (!sig || !timingSafeEqual(sig, await mac(secret, payload))) return null;
  const raw = fromB64url(payload);
  if (!raw) return null;
  let s: unknown;
  try {
    s = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return null;
  }
  if (!s || typeof s !== 'object') return null;
  const { sid, uid, email, role, exp } = s as Record<string, unknown>;
  if (typeof sid !== 'string' || !sid || typeof uid !== 'number' || typeof email !== 'string' || typeof exp !== 'number') return null;
  if (role !== 'admin' && role !== 'member') return null;
  if (exp * 1000 <= nowMs) return null;
  return { sid, uid, email, role, exp };
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export function sessionCookie(value: string, maxAgeSeconds: number): string {
  return `${COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

export function clearCookie(): string {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}
