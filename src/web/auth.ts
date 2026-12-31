// Advisor sign-in for the estimate website.
//
// Accounts come from the APP_USERS environment variable:
//   APP_USERS="sam:long-password,tj:another-password:admin"
// One entry per user, comma-separated: username:password[:admin]. Admins can
// manage the knowledge base. Passwords never leave the server; sessions are
// HMAC-signed cookies (SESSION_SECRET; set it so sign-ins survive restarts).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface User { name: string; admin: boolean }

const COOKIE = 'ed_session';
const TTL_MS = 12 * 60 * 60 * 1000;
const secret = process.env.SESSION_SECRET || randomBytes(32).toString('hex');

export function users(): Map<string, { password: string; admin: boolean }> {
  const map = new Map<string, { password: string; admin: boolean }>();
  for (const raw of (process.env.APP_USERS ?? '').split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const first = entry.indexOf(':');
    if (first <= 0) continue;
    const name = entry.slice(0, first).trim().toLowerCase();
    let password = entry.slice(first + 1);
    let admin = false;
    if (password.endsWith(':admin')) { admin = true; password = password.slice(0, -':admin'.length); }
    if (name && password) map.set(name, { password, admin });
  }
  return map;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/* ---- brute-force guard: 8 failed attempts per IP per 15 minutes ---- */
const fails = new Map<string, { n: number; until: number }>();
export function ipOf(req: IncomingMessage): string {
  const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
export function lockedOut(ip: string): boolean {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() > f.until) { fails.delete(ip); return false; }
  return f.n >= 8;
}
function noteFail(ip: string): void {
  const f = fails.get(ip);
  if (!f || Date.now() > f.until) fails.set(ip, { n: 1, until: Date.now() + 15 * 60 * 1000 });
  else f.n++;
}

export function checkLogin(ip: string, name: string, password: string): User | null {
  const u = users().get(String(name).trim().toLowerCase());
  if (!u || !same(u.password, String(password))) { noteFail(ip); return null; }
  fails.delete(ip);
  return { name: String(name).trim().toLowerCase(), admin: u.admin };
}

function sign(payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function sessionCookie(user: User, secure: boolean): string {
  const payload = Buffer.from(JSON.stringify({ n: user.name, a: user.admin, e: Date.now() + TTL_MS })).toString('base64url');
  const value = `${payload}.${sign(payload)}`;
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${TTL_MS / 1000}${secure ? '; Secure' : ''}`;
}

export function clearCookie(secure: boolean): string {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function currentUser(req: IncomingMessage): User | null {
  const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!cookie) return null;
  const [payload, sig] = cookie.slice(COOKIE.length + 1).split('.');
  if (!payload || !sig || !same(sig, sign(payload))) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { n: string; a: boolean; e: number };
    if (Date.now() > p.e) return null;
    // The account must still exist (removing someone from APP_USERS signs them out).
    const u = users().get(p.n);
    if (!u) return null;
    return { name: p.n, admin: u.admin };
  } catch {
    return null;
  }
}

export function isSecure(req: IncomingMessage): boolean {
  return String(req.headers['x-forwarded-proto'] ?? '').includes('https');
}

export function deny(res: ServerResponse, status: number, error: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error }));
}
