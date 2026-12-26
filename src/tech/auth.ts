// Technician sign-in, tied to each person's Shopmonkey user.
//
// Shopmonkey's API has no way for another site to sign its users in, so nobody types a Shopmonkey password
// here. Instead an admin sends a technician (picked from Shopmonkey's own user list) a one-time link from
// /tech/bay; they choose a password for this tool and sign in with their Shopmonkey email. The login carries
// their Shopmonkey user id, so jobs, inspections and time go under their name. Turning someone off in
// Shopmonkey turns them off here too.
//
// A technician's cookie only works under /tech, never on the estimator's /api routes.
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { IncomingMessage } from 'node:http';
import { currentUser, ipOf } from '../web/auth.js';
import { shopmonkeyRequest } from '../client.js';

export interface TechUser { name: string; role: 'tech' | 'advisor'; shopId?: string; mustChange?: boolean }
export interface Member { id: string; name: string; email: string; tech: boolean; active: boolean }
interface Account { email: string; name: string; salt: string; hash: string; version: string }
interface Book { started?: Record<string, true>; accounts: Record<string, Account>; invites: Record<string, { shopId: string; until: number }> }

const scrypt = promisify(scryptCb) as (p: string, s: string, n: number) => Promise<Buffer>;
const COOKIE = 'tt_session';
const TTL_MS = 30 * 24 * 60 * 60 * 1000; // techs stay signed in on their own phone
const INVITE_MS = 72 * 60 * 60 * 1000;
const secret = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const err = (status: number, m: string): Error => Object.assign(new Error(m), { status });

/* ---- the shop's people, from Shopmonkey ---- */
let people: { at: number; list: Member[] } | undefined;
let asking: Promise<Member[]> | undefined;
function refresh(): Promise<Member[]> {
  asking ??= shopmonkeyRequest<Array<Record<string, unknown>>>('GET', '/user', undefined, { limit: '100' }).then((r) => {
    const list = (Array.isArray(r) ? r : []).map((u) => ({
      id: String(u.id), name: [u.firstName, u.lastName].map((x) => String(x ?? '').trim()).filter(Boolean).join(' '), email: String(u.email ?? '').trim().toLowerCase(), tech: u.assignedTechnician === true, active: u.active === true,
    }));
    if (!list.length) throw new Error('Shopmonkey returned no users');
    people = { at: Date.now(), list }; return list;
  }).finally(() => { asking = undefined; });
  return asking;
}
export async function team(): Promise<Member[]> { return people && Date.now() - people.at < 600_000 ? people.list : refresh(); }
/** What is known right now, without waiting on Shopmonkey. Refreshes in the background when old. */
export function knownTeam(): Member[] | undefined {
  if (!people || Date.now() - people.at > 600_000) refresh().catch(() => {});
  return people?.list;
}

/* ---- accounts, in DATA_DIR/tech/accounts.json (passwords only as scrypt hashes) ---- */
const file = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'tech', 'accounts.json');
let book: Book | undefined;
let writing: Promise<void> = Promise.resolve();
async function load(): Promise<Book> {
  if (book) return book;
  let b: Book = { accounts: {}, invites: {} };
  try { b = { ...b, ...(JSON.parse(await fs.readFile(file(), 'utf8')) as Book) }; }
  catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw err(503, "Logins couldn't be read. Try again."); }
  book ??= b; return book;
}
function save(): Promise<void> {
  const text = JSON.stringify(book), f = file();
  const next = writing.catch(() => {}).then(async () => { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(`${f}.tmp`, text, { mode: 0o600 }); await fs.rename(`${f}.tmp`, f); });
  writing = next; return next;
}
export function _resetAuth(): void { book = undefined; people = undefined; asking = undefined; fails.clear(); }

/*
 * First sign-in without a link: TECH_STARTER_IDS (Shopmonkey user ids) can sign in with TECH_STARTER_PASSWORD until
 * TECH_STARTER_UNTIL. It opens nothing except "choose your own password", and works only until that is done.
 */
function starter(id: string, b: Book): string | undefined {
  const pw = process.env.TECH_STARTER_PASSWORD, until = Date.parse(process.env.TECH_STARTER_UNTIL ?? '');
  const ids = (process.env.TECH_STARTER_IDS ?? '').split(',').map((x) => x.trim());
  return pw && Date.now() < until && ids.includes(id) && !b.accounts[id] && !b.started?.[id] ? pw : undefined;
}
async function setPassword(b: Book, m: Member, password: string): Promise<string> {
  if (password.length < 6 || password.length > 200) throw err(400, 'Use at least 6 characters.');
  if (/^(.)\1+$/.test(password) || '01234567890'.includes(password) || '09876543210'.includes(password) || /^(password|qwerty)/i.test(password)) throw err(400, 'That one is too easy to guess. Try another.');
  const salt = randomBytes(16).toString('hex'), hash = (await scrypt(password, salt, 32)).toString('hex'), version = randomBytes(6).toString('hex');
  b.accounts[m.id] = { email: m.email, name: m.name, salt, hash, version }; // a new version signs out old phones
  (b.started ??= {})[m.id] = true;
  return version;
}
export async function choosePassword(user: TechUser, password: string): Promise<{ user: TechUser; cookie: (secure: boolean) => string }> {
  const b = await load(), m = (await team()).find((x) => x.id === user.shopId && x.active);
  if (!user.mustChange || !m || !starter(m.id, b)) throw err(403, 'Sign in again.');
  const version = await setPassword(b, m, password); await save();
  return { user: { name: m.name, role: 'tech', shopId: m.id }, cookie: (s) => cookieFor(m.id, version, s) };
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const same = (a: string, b: string): boolean => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
// Signed with a "tech" prefix, so this cookie can never pass as an estimator session or the other way round.
const sign = (payload: string): string => createHmac('sha256', secret).update(`tech:${payload}`).digest('base64url');

export async function listTeam(): Promise<Array<{ id: string; name: string; email: string; state: string }>> {
  const b = await load(), now = Date.now();
  return (await team()).filter((m) => m.active && m.tech).map((m) => ({ id: m.id, name: m.name, email: m.email, state: b.accounts[m.id] ? 'ready' : starter(m.id, b) ? 'starter' : Object.values(b.invites).some((i) => i.shopId === m.id && i.until > now) ? 'invited' : 'none' }));
}
/** A one-time link. Making a new one cancels the last one; an existing password keeps working until the link is used. */
export async function invite(shopId: string): Promise<string> {
  const m = (await team()).find((x) => x.id === shopId && x.active && x.tech);
  if (!m) throw err(404, 'That person is not an active technician in Shopmonkey.');
  if (!m.email) throw err(400, `${m.name} has no email in Shopmonkey. Add one there first.`);
  const b = await load(), token = randomBytes(24).toString('base64url');
  for (const [k, i] of Object.entries(b.invites)) if (i.shopId === shopId || i.until < Date.now()) delete b.invites[k];
  b.invites[sha(token)] = { shopId, until: Date.now() + INVITE_MS };
  await save(); return token;
}
export async function removeAccount(shopId: string): Promise<void> {
  const b = await load(); delete b.accounts[shopId]; (b.started ??= {})[shopId] = true;
  for (const [k, i] of Object.entries(b.invites)) if (i.shopId === shopId) delete b.invites[k];
  await save();
}
async function invited(token: string): Promise<Member> {
  const i = (await load()).invites[sha(token)];
  if (!i || i.until < Date.now()) throw err(410, 'This link has expired or was already used. Ask for a new one.');
  const m = (await team()).find((x) => x.id === i.shopId && x.active);
  if (!m) throw err(403, 'Your Shopmonkey account is turned off.');
  return m;
}
export const checkInvite = async (token: string): Promise<{ name: string; email: string }> => { const m = await invited(token); return { name: m.name, email: m.email }; };
export async function acceptInvite(token: string, password: string): Promise<{ user: TechUser; cookie: (secure: boolean) => string }> {
  const m = await invited(token), b = await load(), used = b.invites[sha(token)];
  if (!used) throw err(410, 'This link was already used. Ask for a new one.');
  delete b.invites[sha(token)];
  let version: string;
  try { version = await setPassword(b, m, password); } catch (e) { b.invites[sha(token)] = used; throw e; }
  await save();
  return { user: { name: m.name, role: 'tech', shopId: m.id }, cookie: (s) => cookieFor(m.id, version, s) };
}

/* The whole shop shares one internet address, so failed sign-ins are counted per person, not only per address. */
const fails = new Map<string, { n: number; until: number }>();
const WINDOW = 15 * 60 * 1000;
function count(key: string): number { const f = fails.get(key); if (!f) return 0; if (Date.now() > f.until) { fails.delete(key); return 0; } return f.n; }
function bump(key: string): void { if (fails.size > 5000) fails.clear(); const n = count(key); fails.set(key, { n: n + 1, until: n ? fails.get(key)!.until : Date.now() + WINDOW }); }

const emailNow = (id: string, a: Account): string => people?.list.find((m) => m.id === id)?.email || a.email;
const turnedOff = (id: string): boolean => knownTeam()?.some((m) => m.id === id && !m.active) ?? false;

export async function techLogin(req: IncomingMessage, email: string, password: string): Promise<{ user: TechUser; cookie: (secure: boolean) => string }> {
  const e = email.trim().toLowerCase().slice(0, 200), here = `${ipOf(req)}|${e}`, all = `*|${e}`;
  if (count(here) >= 8 || count(all) >= 30) throw err(429, 'Too many attempts. Try again in 15 minutes.');
  const b = await load();
  if ((process.env.TECH_STARTER_IDS ?? '') && !Object.entries(b.accounts).some(([id, a]) => emailNow(id, a) === e)) {
    const m = (await team()).find((x) => x.email && x.email === e && x.active && x.tech), pw = m && starter(m.id, b);
    if (m && pw && same(pw, password)) { fails.delete(here); return { user: { name: m.name, role: 'tech', shopId: m.id, mustChange: true }, cookie: (s) => cookieFor(m.id, 'starter', s) }; }
  }
  const hit = Object.entries(b.accounts).find(([id, a]) => emailNow(id, a) === e);
  const hash = (await scrypt(password.slice(0, 200), hit?.[1].salt ?? 'none', 32)).toString('hex');
  if (!hit || !same(hash, hit[1].hash)) { bump(here); bump(all); throw err(401, 'Wrong email or password.'); }
  if (turnedOff(hit[0])) throw err(403, 'Your Shopmonkey account is turned off.');
  fails.delete(here);
  return { user: { name: hit[1].name, role: 'tech', shopId: hit[0] }, cookie: (s) => cookieFor(hit[0], hit[1].version, s) };
}

function cookieFor(id: string, version: string, secure: boolean): string {
  const payload = Buffer.from(JSON.stringify({ i: id, v: version, e: Date.now() + TTL_MS })).toString('base64url');
  return `${COOKIE}=${payload}.${sign(payload)}; Path=/tech; HttpOnly; SameSite=Strict; Max-Age=${TTL_MS / 1000}${secure ? '; Secure' : ''}`;
}
export const clearTechCookie = (secure: boolean): string => `${COOKIE}=; Path=/tech; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;

export async function techUser(req: IncomingMessage): Promise<TechUser | null> {
  const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (cookie) {
    const [payload, sig] = cookie.slice(COOKIE.length + 1).split('.');
    if (payload && sig && same(sig, sign(payload))) {
      let p: { i?: string; v?: string; e?: number } = {};
      try { p = JSON.parse(Buffer.from(payload, 'base64url').toString()) as typeof p; } catch { /* not ours */ }
      if (p.i && p.v === 'starter' && Date.now() < Number(p.e) && starter(p.i, await load()) && !turnedOff(p.i)) return { name: knownTeam()?.find((m) => m.id === p.i)?.name ?? '', role: 'tech', shopId: p.i, mustChange: true };
      const a = p.i && Date.now() < Number(p.e) ? (await load()).accounts[p.i] : undefined;
      if (a && a.version === p.v && !turnedOff(p.i!)) return { name: a.name, role: 'tech', shopId: p.i };
    }
  }
  const u = currentUser(req);
  // The office clocks on as the shop's own Shopmonkey account (TECH_OFFICE_ID), when one is set.
  return u ? { name: u.name, role: 'advisor', shopId: process.env.TECH_OFFICE_ID || undefined } : null;
}
