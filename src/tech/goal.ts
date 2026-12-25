// Daily labour goal: the shop's goal for the day is (techs working today) x (goal per tech), at the shop's labour
// rate. Booked work comes from today's appointments (and orders a tech clocked on today); a labour line counts as
// done on the day its tech marks it complete, at its own hours x rate. Each tech's share is the labour assigned to them.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { shopmonkeyRequest, sanitizePathParam as sp, getDefaultLocationId } from '../client.js';
import { team } from './auth.js';
import { dayStart } from './recent.js';
import { fail, type Row } from './shop.js';

const rows = (x: unknown): Row[] => (Array.isArray(x) ? (x as Row[]) : []);
const str = (x: unknown): string => (typeof x === 'string' ? x : x == null ? '' : String(x));

export interface GoalSettings { perTech: number; minPerTech: number; rate: number; skip: string[]; off: Record<string, string[]> }
const DEFAULTS: GoalSettings = { perTech: 1000, minPerTech: 800, rate: 180, skip: [], off: {} };
const file = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'tech', 'goal.json');
let settings: GoalSettings | undefined;
export function _resetGoal(): void { settings = undefined; cache.clear(); }
export async function getSettings(): Promise<GoalSettings> {
  if (settings) return settings;
  try { settings = { ...DEFAULTS, ...(JSON.parse(await fs.readFile(file(), 'utf8')) as Partial<GoalSettings>) }; } catch { settings = { ...DEFAULTS }; }
  return settings;
}
async function store(): Promise<void> {
  const f = file(); await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(`${f}.tmp`, JSON.stringify(settings)); await fs.rename(`${f}.tmp`, f);
}
const money = (n: unknown, lo: number, hi: number) => { const v = Number(n); if (!Number.isFinite(v) || v < lo || v > hi) throw fail(400, `Pick an amount between ${lo} and ${hi}.`); return Math.round(v * 100) / 100; };
/** Admin changes: goal per tech, minimum, labour rate, techs never counted. */
export async function saveSettings(b: Row): Promise<GoalSettings> {
  const s = await getSettings();
  if (b.perTech !== undefined) s.perTech = money(b.perTech, 50, 10_000);
  if (b.minPerTech !== undefined) s.minPerTech = money(b.minPerTech, 0, 10_000);
  if (b.rate !== undefined) s.rate = money(b.rate, 50, 1000);
  if (Array.isArray(b.skip)) s.skip = (b.skip as unknown[]).map(str).filter(Boolean).slice(0, 50);
  await store(); cache.clear(); return s;
}
/** Mark a tech off (or back on) for one day, so the shop's goal for that day leaves them out. */
export async function setOff(date: string, techId: string, off: boolean): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(400, 'Bad date');
  const s = await getSettings(), list = new Set(s.off[date] ?? []);
  if (off) list.add(techId); else list.delete(techId);
  s.off[date] = [...list];
  for (const d of Object.keys(s.off)) if (d < dayStart(new Date(), 30).date) delete s.off[d]; // keep a month
  await store(); cache.clear();
}

const cache = new Map<string, { at: number; p: Promise<Row> }>();
/** Shared, cached: the board is opened on several screens and Shopmonkey rate-limits hard. */
export function board(now = new Date()): Promise<Row> {
  const day = dayStart(now), hit = cache.get(day.date);
  if (hit && Date.now() - hit.at < 60_000) return hit.p;
  const next = dayStart(new Date(day.at + 30 * 3600_000)).at; // next midnight (23 or 25 h away on clock-change days)
  const p = build(day.at, next, day.date);
  cache.set(day.date, { at: Date.now(), p }); p.catch(() => cache.delete(day.date));
  return p;
}

async function ordersForDay(from: number, to: number): Promise<string[]> {
  const loc = getDefaultLocationId(), ids = new Set<string>();
  const appts = await shopmonkeyRequest<Row[]>('POST', '/appointment/search', {
    where: { startDate: { gte: new Date(from - 7 * 86400_000).toISOString(), lte: new Date(to).toISOString() }, endDate: { gte: new Date(from).toISOString() }, ...(loc ? { locationId: loc } : {}) },
    orderBy: { startDate: 'desc' }, limit: 100,
  });
  for (const a of rows(appts)) {
    const s = Date.parse(str(a.startDate)), e = Date.parse(str(a.endDate)) || s;
    if (!a.orderId || s > to || (s < from && e <= from) || /cancel|declin/i.test(str(a.confirmationStatus)) || a.cancellationNote) continue;
    ids.add(str(a.orderId));
  }
  // Walk-ins and carry-overs: anything a tech clocked on to today.
  try {
    const t = await shopmonkeyRequest<Row[]>('POST', '/timesheet/search', { where: { clockIn: { gte: new Date(from).toISOString() } }, orderBy: { clockIn: 'desc' }, limit: 100 });
    for (const x of rows(t)) if (x.orderId && Date.parse(str(x.clockIn)) >= from && Date.parse(str(x.clockIn)) < to) ids.add(str(x.orderId));
  } catch { /* appointments alone */ }
  return [...ids];
}

async function build(from: number, to: number, date: string): Promise<Row> {
  const s = await getSettings();
  const people = (await team()).filter((m) => m.tech && m.active && !s.skip.includes(m.id));
  const off = new Set(s.off[date] ?? []);
  const orderIds = await ordersForDay(from, to);
  const services: Array<{ order: string; list: Row[] }> = [];
  for (let i = 0; i < orderIds.length; i += 3) { // three at a time, gently
    const chunk = orderIds.slice(i, i + 3);
    services.push(...(await Promise.all(chunk.map(async (id) => ({ order: id, list: rows(await shopmonkeyRequest<Row[]>('GET', `/order/${sp(id)}/service`).catch(() => [])) })))));
  }
  type Tally = { done: number; doneHours: number; booked: number; pending: number };
  const blank = (): Tally => ({ done: 0, doneHours: 0, booked: 0, pending: 0 });
  const per = new Map<string, Tally>(), shop = blank(); let unassigned = 0;
  for (const { list } of services) for (const sv of list) {
    if (sv.authorizationStatus === 'Declined') continue;
    const approved = sv.recommended !== true || sv.authorizationStatus === 'Authorized';
    for (const l of rows(sv.labors)) {
      const hrs = Number(l.hours ?? 0); if (!(hrs > 0)) continue;
      const dollars = hrs * Number(l.rateCents ?? s.rate * 100) / 100, tech = str(l.technicianId), t = tech ? (per.get(tech) ?? per.set(tech, blank()).get(tech)!) : undefined;
      const doneAt = Date.parse(str(l.completedDate));
      if (l.completed === true) {
        if (doneAt >= from && doneAt < to) { shop.done += dollars; shop.doneHours += hrs; if (t) { t.done += dollars; t.doneHours += hrs; } }
        continue; // finished on another day
      }
      if (approved) { shop.booked += hrs; if (t) t.booked += hrs; else unassigned += hrs; } else { shop.pending += hrs; if (t) t.pending += hrs; }
    }
  }
  const working = people.filter((m) => !off.has(m.id) || per.get(m.id)?.done);
  const goal = working.length * s.perTech, goalHours = goal / s.rate, r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    date, rate: s.rate, perTech: s.perTech, minPerTech: s.minPerTech, techsWorking: working.length,
    goal, minimum: working.length * s.minPerTech, goalHours: r2(goalHours),
    done: r2(shop.done), doneHours: r2(shop.doneHours), leftToGoal: r2(Math.max(0, goal - shop.done)), hoursLeft: r2(Math.max(0, (goal - shop.done) / s.rate)),
    booked: r2(shop.booked), pending: r2(shop.pending), unassigned: r2(unassigned),
    // How many more hours need booking (beyond what's done and what's on today's cars) to reach the goal.
    toBook: r2(Math.max(0, goalHours - shop.doneHours - shop.booked)),
    orders: orderIds.length,
    techs: people.map((m) => { const t = per.get(m.id) ?? blank(); return { id: m.id, name: m.name, off: off.has(m.id) && !t.done, done: r2(t.done), doneHours: r2(t.doneHours), booked: r2(t.booked), pending: r2(t.pending),
      pct: Math.round(100 * t.done / s.perTech), hitMinimum: t.done >= s.minPerTech, hitGoal: t.done >= s.perTech }; })
      .sort((a, b) => Number(a.off) - Number(b.off) || b.done - a.done || b.booked - a.booked),
    updated: new Date().toISOString(),
  };
}
