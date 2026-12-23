// Technician sign-in, kept separate from the estimate website's sign-in.
//
//   TECH_USERS="kamal:long-password:<Shopmonkey user id>,mike:another:<id>"
//
// A technician's cookie only works under /tech, never on the estimator's /api routes.
// People signed in to the estimator can also open the tech tool (role "advisor").
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { currentUser, ipOf } from '../web/auth.js';

export interface TechUser { name: string; role: 'tech' | 'advisor'; shopId?: string }

const COOKIE = 'tt_session';
const TTL_MS = 30 * 24 * 60 * 60 * 1000; // techs stay signed in on their own phone
const secret = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function techUsers(): Map<string, { password: string; shopId?: string }> {
  const map = new Map<string, { password: string; shopId?: string }>();
  for (const raw of (process.env.TECH_USERS ?? '').split(',')) {
    const entry = raw.trim();
    const first = entry.indexOf(':');
    if (first <= 0) continue;
    const name = entry.slice(0, first).trim().toLowerCase();
    let password = entry.slice(first + 1);
    let shopId: string | undefined;
    const last = password.lastIndexOf(':');
    if (last > 0 && UUID.test(password.slice(last + 1).trim())) { shopId = password.slice(last + 1).trim(); password = password.slice(0, last); }
    if (name && password) map.set(name, { password, shopId });
  }
  return map;
}

const same = (a: string, b: string): boolean => {
  const x = createHmac('sha256', secret).update(a).digest(), y = createHmac('sha256', secret).update(b).digest();
  return timingSafeEqual(x, y);
};
// Signed with a "tech" prefix, so this cookie can never pass as an estimator session or the other way round.
const sign = (payload: string): string => createHmac('sha256', secret).update(`tech:${payload}`).digest('base64url');

/* The whole shop shares one internet address, so failed sign-ins are counted per person, not only per address. */
const fails = new Map<string, { n: number; until: number }>();
const WINDOW = 15 * 60 * 1000;
function count(key: string): number { const f = fails.get(key); if (!f) return 0; if (Date.now() > f.until) { fails.delete(key); return 0; } return f.n; }
function bump(key: string): void { if (fails.size > 5000) fails.clear(); const n = count(key); fails.set(key, { n: n + 1, until: n ? fails.get(key)!.until : Date.now() + WINDOW }); }

export function techLogin(req: IncomingMessage, name: string, password: string): TechUser | 'locked' | null {
  const n = name.trim().toLowerCase().slice(0, 60), here = `${ipOf(req)}|${n}`, all = `*|${n}`;
  if (count(here) >= 8 || count(all) >= 30) return 'locked';
  const u = techUsers().get(n);
  if (!u || !same(u.password, password)) { bump(here); bump(all); return null; }
  fails.delete(here);
  return { name: n, role: 'tech', shopId: u.shopId };
}

export function techCookie(user: TechUser, secure: boolean): string {
  const payload = Buffer.from(JSON.stringify({ n: user.name, e: Date.now() + TTL_MS })).toString('base64url');
  return `${COOKIE}=${payload}.${sign(payload)}; Path=/tech; HttpOnly; SameSite=Strict; Max-Age=${TTL_MS / 1000}${secure ? '; Secure' : ''}`;
}
export const clearTechCookie = (secure: boolean): string => `${COOKIE}=; Path=/tech; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;

export function techUser(req: IncomingMessage): TechUser | null {
  const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (cookie) {
    const [payload, sig] = cookie.slice(COOKIE.length + 1).split('.');
    if (payload && sig && same(sig, sign(payload))) {
      try {
        const p = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { n: string; e: number };
        const u = Date.now() < p.e ? techUsers().get(p.n) : undefined; // removed from TECH_USERS = signed out
        if (u) return { name: p.n, role: 'tech', shopId: u.shopId };
      } catch { /* fall through */ }
    }
  }
  const a = currentUser(req);
  return a ? { name: a.name, role: 'advisor' } : null;
}
