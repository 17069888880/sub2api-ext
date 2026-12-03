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

// The purpose is part of the MAC input, so a token minted for one cookie can never be
// replayed as another (e.g. a pending-2FA token as a session).
async function signToken(secret: string, purpose: string, body: object): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(body)));
  return `${payload}.${b64url(await mac(secret, `${purpose}.${payload}`))}`;
}

async function verifyToken(secret: string, purpose: string, token: string, nowMs: number): Promise<Record<string, unknown> | null> {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payload = token.slice(0, dot);
  const sig = fromB64url(token.slice(dot + 1));
  if (!sig || !timingSafeEqual(sig, await mac(secret, `${purpose}.${payload}`))) return null;
  const raw = fromB64url(payload);
  if (!raw) return null;
  let s: unknown;
  try {
    s = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return null;
  }
  if (!s || typeof s !== 'object') return null;
  const body = s as Record<string, unknown>;
  if (typeof body.exp !== 'number' || body.exp * 1000 <= nowMs) return null;
  return body;
}

export function signSession(secret: string, s: Session): Promise<string> {
  return signToken(secret, 'session', s);
}

export async function verifySession(secret: string, token: string, nowMs: number): Promise<Session | null> {
  const s = await verifyToken(secret, 'session', token, nowMs);
  if (!s) return null;
  const { sid, uid, email, role, exp } = s;
  if (typeof sid !== 'string' || !sid || typeof uid !== 'number' || typeof email !== 'string' || typeof exp !== 'number') return null;
  if (role !== 'admin' && role !== 'member') return null;
  return { sid, uid, email, role, exp };
}

// Pending 2FA step: holds the gateway's temp_token between the password step and the code
// step, so the single-use Turnstile token is not needed twice. The temp_token is encrypted
// (AES-GCM, key derived from SESSION_SECRET via HKDF) so the browser cannot read it, and the
// whole cookie is HMAC-signed.
export const PENDING_COOKIE = 'ext_pending';
export const PENDING_TTL_SECONDS = 5 * 60;
export type Pending = { pid: string; email: string; exp: number; tempToken: string };

const aesKeyCache = new Map<string, Promise<CryptoKey>>();
function aesKey(secret: string): Promise<CryptoKey> {
  let key = aesKeyCache.get(secret);
  if (!key) {
    key = crypto.subtle
      .importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey'])
      .then((base) =>
        crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('sub2api-ext'), info: enc.encode('ext_pending temp_token v1') },
          base,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt'],
        ),
      );
    aesKeyCache.set(secret, key);
  }
  return key;
}

export async function signPending(secret: string, email: string, tempToken: string, nowMs: number): Promise<string> {
  const pid = newSessionId();
  const exp = Math.floor(nowMs / 1000) + PENDING_TTL_SECONDS;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(pid) }, await aesKey(secret), enc.encode(tempToken)),
  );
  return signToken(secret, 'pending', { pid, email, exp, iv: b64url(iv), ct: b64url(ct) });
}

export async function verifyPending(secret: string, token: string, nowMs: number): Promise<Pending | null> {
  const p = await verifyToken(secret, 'pending', token, nowMs);
  if (!p || typeof p.pid !== 'string' || typeof p.email !== 'string' || typeof p.iv !== 'string' || typeof p.ct !== 'string') return null;
  const iv = fromB64url(p.iv);
  const ct = fromB64url(p.ct);
  if (!iv || !ct) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(p.pid) }, await aesKey(secret), ct);
    return { pid: p.pid, email: p.email, exp: p.exp as number, tempToken: new TextDecoder().decode(pt) };
  } catch {
    return null;
  }
}

export function pendingCookie(value: string): string {
  return `${PENDING_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/api/; Max-Age=${PENDING_TTL_SECONDS}`;
}

export function clearPendingCookie(): string {
  return `${PENDING_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/api/; Max-Age=0`;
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
