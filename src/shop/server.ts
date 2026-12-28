// TJ Shop: web server. /v3/* is the Shopmonkey-compatible API (API key or office sign-in),
// /shop is the office screens. Runs on its own for now; it is not connected to the estimator
// or tech tool yet. Later: point SHOPMONKEY_BASE_URL at <this server>/v3.

import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, type Row } from './db.js';
import { Shop, ShopError } from './core.js';
import { run, envelope, readBody, send } from './api.js';

export interface ShopConfig {
  dbFile?: string;            // default DATA_DIR/shop/shop.db
  apiKeys?: string[];         // keys the estimator / tech tool will use (Bearer)
  secret?: string;            // signs sign-in cookies
  owner?: { email: string; password: string; name?: string };
}

const SESSION_HOURS = 12;
const COOKIE = 'tjshop';
const str = (v: unknown) => (v == null ? '' : String(v));

export function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString('hex');
  return `scrypt:${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
}
export function checkPassword(pw: string, stored: unknown): boolean {
  const [kind, salt, hex] = str(stored).split(':');
  if (kind !== 'scrypt' || !salt || !hex) return false;
  const a = scryptSync(pw, salt, 32), b = Buffer.from(hex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** First run: a location, board columns and a basic inspection, so the screens aren't empty. */
export function seed(shop: Shop): void {
  const s = shop.store;
  if (!s.list('location').length) s.insert('location', { name: shop.settings.name, city: 'Richmond', state: 'BC', country: 'CA', timeZone: shop.settings.timeZone, deleted: false });
  if (!s.list('workflow_status').length) {
    ['Estimates', 'Waiting on approval', 'Approved', 'In progress', 'Waiting on parts', 'Ready for pickup', 'Done']
      .forEach((name, ordinal) => s.insert('workflow_status', { name, ordinal, deleted: false }));
  }
  if (!s.list('inspection_template').length) {
    const items = ['Tires and tread depth', 'Brakes (pads, rotors, lines)', 'Steering and suspension', 'Fluids and leaks', 'Belts and hoses', 'Battery and charging', 'Lights and wipers', 'Exhaust', 'Engine air and cabin filters', 'Undercarriage']
      .map((name, ordinal) => ({ name, ordinal }));
    s.insert('inspection_template', { name: 'Vehicle inspection', items, deleted: false });
  }
}

export function createShop(cfg: ShopConfig = {}): { shop: Shop; handle: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>; server: () => Server } {
  const file = cfg.dbFile ?? join(process.env.DATA_DIR ?? './data', 'shop', 'shop.db');
  const shop = new Shop(new Store(file));
  seed(shop);
  const secret = cfg.secret || randomBytes(32).toString('hex');
  const keys = (cfg.apiKeys ?? []).filter((k) => k.length >= 24);

  if (cfg.owner?.email && cfg.owner.password && !shop.store.list('user', (u) => str(u.email).toLowerCase() === cfg.owner!.email.toLowerCase()).length) {
    shop.store.insert('user', { firstName: cfg.owner.name ?? 'Owner', lastName: '', email: cfg.owner.email, role: 'admin', active: true, technician: false, deleted: false, passwordHash: hashPassword(cfg.owner.password) });
  }

  const sign = (v: string) => createHmac('sha256', secret).update(v).digest('base64url');
  const makeCookie = (userId: string) => { const v = `${userId}.${Date.now() + SESSION_HOURS * 3600_000}`; return `${v}.${sign(v)}`; };
  const readCookie = (req: IncomingMessage): Row | undefined => {
    const raw = str(req.headers.cookie).split(/;\s*/).find((c) => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
    if (!raw) return undefined;
    const [id, exp, mac] = decodeURIComponent(raw).split('.');
    if (!id || !exp || !mac || !same(mac, sign(`${id}.${exp}`)) || Number(exp) < Date.now()) return undefined;
    const u = shop.store.get('user', id);
    return u && u.active !== false && u.deleted !== true ? u : undefined;
  };

  /** Who is calling: an API key (the estimator / tech tool later) or a signed-in office user. */
  const who = (req: IncomingMessage): { name: string; admin: boolean } | undefined => {
    const auth = str(req.headers.authorization);
    if (auth.startsWith('Bearer ')) { const k = auth.slice(7).trim(); return keys.some((x) => same(x, k)) ? { name: 'api', admin: true } : undefined; }
    const u = readCookie(req);
    return u ? { name: str(u.email || u.id), admin: u.role === 'admin' } : undefined;
  };

  const here = dirname(fileURLToPath(import.meta.url));
  let page: string | undefined;
  const pageHtml = () => (page ??= readFileSync(join(here, '..', '..', 'public', 'shop.html'), 'utf8'));
  const html = (res: ServerResponse) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(pageHtml());
  };

  /** Handles /shop and /v3 requests; returns false for anything else (so it can sit inside another server). */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://x');
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (url.pathname === '/shop' || url.pathname === '/shop/') { html(res); return true; }
      if (url.pathname === '/shop/login' && method === 'POST') {
        const b = (await readBody(req)) as Row | undefined;
        const email = str(b?.email).trim().toLowerCase();
        const u = shop.store.list('user', (x) => str(x.email).toLowerCase() === email && x.active !== false && x.deleted !== true)[0];
        if (!u || !checkPassword(str(b?.password), u.passwordHash)) { send(res, 401, { success: false, message: 'Wrong email or password' }); return true; }
        res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeCookie(str(u.id)))}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`);
        send(res, 200, { success: true, data: { name: [u.firstName, u.lastName].filter(Boolean).join(' '), admin: u.role === 'admin' } });
        return true;
      }
      if (url.pathname === '/shop/logout') { res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0`); send(res, 200, { success: true, data: {} }); return true; }
      if (url.pathname === '/shop/me') {
        const u = readCookie(req);
        send(res, u ? 200 : 401, u ? { success: true, data: { name: [u.firstName, u.lastName].filter(Boolean).join(' '), admin: u.role === 'admin', shop: shop.settings.name } } : { success: false, message: 'Sign in' });
        return true;
      }
      if (url.pathname === '/shop/password' && method === 'POST') {
        const w = who(req); if (!w?.admin) { send(res, 403, { success: false, message: 'Admins only' }); return true; }
        const b = (await readBody(req)) as Row | undefined;
        const u = shop.store.get('user', str(b?.userId));
        if (!u || str(b?.password).length < 8) { send(res, 400, { success: false, message: 'Pick a user and a password of 8+ characters' }); return true; }
        shop.store.update('user', str(u.id), { passwordHash: hashPassword(str(b?.password)) });
        send(res, 200, { success: true, data: { id: u.id } });
        return true;
      }
      if (!url.pathname.startsWith('/v3/') && url.pathname !== '/v3') return false;

      const w = who(req);
      if (!w) { send(res, 401, { success: false, message: 'Sign in or send an API key', code: 'unauthorized' }); return true; }
      // Cookie sign-ins must come from our own page (blocks cross-site form posts).
      if (!str(req.headers.authorization) && method !== 'GET' && req.headers['x-shop'] !== '1') { send(res, 403, { success: false, message: 'Missing X-Shop header' }); return true; }
      if (url.pathname.startsWith('/v3/shop/settings') && method !== 'GET' && !w.admin) { send(res, 403, { success: false, message: 'Admins only' }); return true; }
      const body = method === 'GET' ? undefined : await readBody(req);
      const reply = await run(shop, { method, path: url.pathname, query: url.searchParams, body, user: w.name });
      send(res, reply.status, envelope(reply));
      return true;
    } catch (e) {
      const status = e instanceof ShopError ? e.status : 500;
      send(res, status, { success: false, message: e instanceof Error ? e.message : String(e) });
      return true;
    }
  }

  return {
    shop, handle,
    server: () => createServer((req, res) => { void handle(req, res).then((done) => { if (!done) { res.writeHead(302, { Location: '/shop' }); res.end(); } }); }),
  };
}
