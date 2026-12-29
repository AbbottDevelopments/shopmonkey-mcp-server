// The tech tool's history: this week's and last week's jobs, and search by customer name or vehicle,
// so a tech who can't remember the RO number can still find the car. Reads the order list the invoice
// index already keeps, plus the newest orders straight from Shopmonkey (at most every 5 minutes).
import { shopmonkeyRequest } from '../client.js';
import { orderListSnapshot, slimOrder, type SlimOrder } from '../tools/history.js';
import type { Row } from './shop.js';

let fresh: { at: number; list: SlimOrder[] } = { at: 0, list: [] };
let refreshing: Promise<SlimOrder[]> | undefined;
const DAYS = 60, CHUNK = 15 * 86400_000;

/** Orders changed between two times, asked of Shopmonkey with a filter (its plain paging comes in no set order and
 *  skips orders). A window that comes back full is split in half until every part fits in one page. */
async function changedBetween(from: number, to: number, depth = 0): Promise<SlimOrder[] | undefined> {
  const page = await shopmonkeyRequest<Row[]>('GET', '/order', undefined, { where: JSON.stringify({ updatedDate: { gte: new Date(from).toISOString(), lt: new Date(to).toISOString() } }), limit: '100' });
  if (!Array.isArray(page)) return undefined;
  const inside = page.every((o) => { const t = Date.parse(String(o.updatedDate ?? '')); return t >= from && t < to; });
  if (!inside) return undefined; // filter ignored: let the caller fall back
  if (page.length < 100 || depth >= 8) return page.map(slimOrder);
  const mid = from + Math.floor((to - from) / 2);
  const [a, b] = [await changedBetween(from, mid, depth + 1), await changedBetween(mid, to, depth + 1)];
  return a && b ? [...a, ...b] : undefined;
}

async function readRecent(): Promise<SlimOrder[]> {
  const now = Date.now() + 60_000, list: SlimOrder[] = [];
  const windows: [number, number][] = [];
  for (let to = now; to > now - DAYS * 86400_000; to -= CHUNK) windows.push([to - CHUNK, to]);
  let ok = true;
  for (let i = 0; i < windows.length && ok; i += 3) {
    const got = await Promise.all(windows.slice(i, i + 3).map(([f, t]) => changedBetween(f, t).catch(() => undefined)));
    for (const g of got) { if (!g) { ok = false; break; } list.push(...g); }
  }
  if (ok) return list;
  // Filter not available: read the plain pages (may miss a few).
  const pages: SlimOrder[] = [];
  for (let skip = 0; skip < 5000; skip += 100) {
    let page: Row[];
    try { page = await shopmonkeyRequest<Row[]>('GET', '/order', undefined, { limit: '100', skip: String(skip) }); } catch { break; }
    if (!Array.isArray(page)) break;
    pages.push(...page.map(slimOrder));
    if (page.length < 100) break;
  }
  return pages;
}

/** The last 60 days of orders, at most 2 minutes old. After the first read, an old copy is answered straight away
 *  while a fresh one is fetched in the background, so a tech never waits on Shopmonkey. */
async function newest(): Promise<SlimOrder[]> {
  const age = Date.now() - fresh.at;
  if (age < 2 * 60_000) return fresh.list;
  refreshing ??= readRecent().then((list) => { fresh = { at: Date.now(), list }; return list; }).finally(() => { refreshing = undefined; });
  if (fresh.at && age < 6 * 3600_000) { refreshing.catch(() => undefined); return fresh.list; }
  return refreshing;
}
export function _resetRecent(): void { fresh = { at: 0, list: [] }; refreshing = undefined; }
/** Read the newest orders now (after an estimate is made, so the tech tool finds it straight away). */
export function refreshRecent(): void { refreshing ??= readRecent().then((list) => { fresh = { at: Date.now(), list }; return list; }).finally(() => { refreshing = undefined; }); refreshing.catch(() => undefined); }

async function allOrders(): Promise<SlimOrder[]> {
  const byId = new Map<string, SlimOrder>();
  for (const o of [...orderListSnapshot(), ...(await newest())]) {
    const had = byId.get(o.id);
    if (!had || o.updated > had.updated) byId.set(o.id, o);
  }
  return [...byId.values()].filter((o) => !o.deleted);
}

const TZ = 'America/Vancouver';
function zoned(t: number): { y: number; m: number; d: number; wd: number; h: number; mi: number } {
  const f = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: +f.year, m: +f.month, d: +f.day, wd: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(f.weekday), h: +f.hour, mi: +f.minute };
}
/** Midnight in the shop's time zone, `daysBack` days ago, as a timestamp, plus its date as YYYY-MM-DD. */
export function dayStart(now: Date, daysBack = 0): { at: number; date: string } {
  const z = zoned(now.getTime());
  const guess = Date.UTC(z.y, z.m - 1, z.d - daysBack);
  const g = zoned(guess);
  const at = guess - (Date.UTC(g.y, g.m - 1, g.d, g.h, g.mi) - guess);
  const d = zoned(at + 3600_000);
  return { at, date: `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` };
}
/** Monday 00:00 in the shop's time zone, `weeksBack` weeks ago, as a timestamp (works whatever the server's zone). */
export function weekStart(now: Date, weeksBack: number): number {
  const z = zoned(now.getTime());
  const guess = Date.UTC(z.y, z.m - 1, z.d - z.wd - 7 * weeksBack);
  // Shift by the zone's offset at that moment (handles daylight saving).
  const g = zoned(guess);
  const offset = Date.UTC(g.y, g.m - 1, g.d, g.h, g.mi) - guess;
  return guess - offset;
}

const out = (o: SlimOrder) => ({ id: o.id, number: o.number, status: o.status, customer: o.customer, vehicle: o.vehicle || 'Vehicle not set', date: o.updated, hours: o.hours });

/** Jobs created or worked on this week (weeksBack 0) or last week (1), newest first. */
export async function recentJobs(weeksBack: number, now = new Date()): Promise<Row> {
  const from = weekStart(now, weeksBack), to = weekStart(now, weeksBack - 1);
  const list = (await allOrders()).filter((o) => { const c = Date.parse(o.created), u = Date.parse(o.updated); return (c >= from && c < to) || (u >= from && u < to); })
    .sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 200);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), jobs: list.map(out) };
}

/** Find jobs by customer name, vehicle (e.g. "civic", "2017 rogue") or RO number; every word must match. */
export async function searchJobs(q: string): Promise<Row> {
  const words = q.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.some((w) => w.length > 1 || /\d/.test(w))) return { jobs: [] };
  // A single letter is an initial ("Bobby D"): it must start a word. Longer words can match anywhere.
  const fits = (hay: string, w: string) => (w.length === 1 && !/\d/.test(w) ? hay.split(' ').some((x) => x.startsWith(w)) : hay.includes(w));
  const list = (await allOrders()).filter((o) => { const hay = `${o.number} ${o.customer} ${o.vehicle}`.toLowerCase().replace(/[^a-z0-9 ]/g, ''); return words.every((w) => fits(hay, w)); })
    .sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 40);
  return { jobs: list.map(out) };
}
