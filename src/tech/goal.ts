// Daily labour goal: the shop's goal for the day is (techs working today) x (goal per tech), at the shop's labour
// rate. Booked work comes from today's appointments (and orders a tech clocked on today); a labour line counts as
// done on the day its tech marks it complete, at its own hours x rate. Each tech's share is the labour assigned to them.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { shopmonkeyRequest, sanitizePathParam as sp, getDefaultLocationId } from '../client.js';
import { team } from './auth.js';
import { dayStart } from './recent.js';
import { invoiceMoneySnapshot, orderListSnapshot, shopDay } from '../tools/history.js';
import { fail, getOrder, type Row } from './shop.js';

const rows = (x: unknown): Row[] => (Array.isArray(x) ? (x as Row[]) : []);
const str = (x: unknown): string => (typeof x === 'string' ? x : x == null ? '' : String(x));

export interface GoalSettings {
  perTech: number; minPerTech: number; rate: number; skip: string[]; off: Record<string, string[]>;
  // Profit: daily goal, each tech's hourly wage (default for anyone not set), paid hours a day, and overhead.
  profitGoal: number; wages: Record<string, number>; defaultWage: number; paidHours: number; overheadMonthly: number; workDays: number;
}
const DEFAULTS: GoalSettings = { perTech: 1000, minPerTech: 800, rate: 180, skip: [], off: {}, profitGoal: 10000, wages: {}, defaultWage: 40, paidHours: 8, overheadMonthly: 0, workDays: 22 };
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
  if (b.profitGoal !== undefined) s.profitGoal = money(b.profitGoal, 0, 1_000_000);
  if (b.defaultWage !== undefined) s.defaultWage = money(b.defaultWage, 0, 500);
  if (b.paidHours !== undefined) s.paidHours = money(b.paidHours, 0, 24);
  if (b.overheadMonthly !== undefined) s.overheadMonthly = money(b.overheadMonthly, 0, 10_000_000);
  if (b.workDays !== undefined) s.workDays = money(b.workDays, 1, 31);
  if (b.wages && typeof b.wages === 'object') for (const [k, v] of Object.entries(b.wages as Row)) { if (v === null || v === '') delete s.wages[k]; else s.wages[str(k)] = money(v, 0, 500); }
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

/* ---- profit, from Shopmonkey's own numbers on the orders INVOICED today (like Shopmonkey's sales reports) ---- */
const cents = (x: unknown) => Number(x ?? 0) / 100;
let whereWorks: boolean | undefined; // does GET /order honour a where filter? learned on first use
async function invoicedOn(from: number, to: number, candidates: string[]): Promise<{ orders: Row[]; complete: boolean }> {
  const inDay = (o: Row) => { const t = Date.parse(str(o.invoicedDate)); return t >= from && t < to && o.deleted !== true; };
  const found = new Map<string, Row>();
  if (whereWorks !== false) {
    try {
      const list = rows(await shopmonkeyRequest<Row[]>('GET', '/order', undefined, { where: JSON.stringify({ invoicedDate: { gte: new Date(from).toISOString(), lt: new Date(to).toISOString() } }), limit: '100' }));
      // If Shopmonkey ignored the filter we'd get a random page: then fall back to the orders we know were worked on.
      whereWorks = list.length === 0 ? whereWorks : list.every(inDay);
      process.stdout.write(`profit ${JSON.stringify({ where: whereWorks, got: list.length })}\n`);
      if (whereWorks) for (const o of list) found.set(str(o.id), o);
    } catch { whereWorks = false; }
  }
  // Orders worked on today or recently changed (appointments, clock-ins, the order index) - read fresh, keep the invoiced ones.
  const recent = orderListSnapshot().filter((o) => Date.parse(o.updated) >= from - 3 * 86400_000 && o.status !== 'Estimate').map((o) => o.id);
  const ids = [...new Set([...candidates, ...recent])].filter((id) => !found.has(id)).slice(0, 60);
  for (let i = 0; i < ids.length; i += 3) {
    const got = await Promise.all(ids.slice(i, i + 3).map((id) => shopmonkeyRequest<Row>('GET', `/order/${sp(id)}`).catch(() => undefined)));
    for (const o of got) if (o && inDay(o)) found.set(str(o.id), o);
  }
  return { orders: [...found.values()], complete: whereWorks === true };
}

/** Tax on an order. In BC Shopmonkey leaves taxCents at 0 and records GST and PST by themselves. */
const taxOf = (o: Row) => cents(o.taxCents) || cents(o.gstCents) + cents(o.pstCents) + cents(o.hstCents);

/** Sales before tax and gross profit by month, worked out as on the daily board, from the last full scan of the orders
 *  (no extra requests to Shopmonkey). Totals only. Gross is before the techs' pay and overhead. */
export async function books(months = 13): Promise<Row> {
  const snap = invoiceMoneySnapshot(); if (!snap) throw fail(503, 'The invoices are still being read. Try again in a few minutes');
  const s = await getSettings(), r2 = (n: number) => Math.round(n * 100) / 100, by = new Map<string, Row[]>();
  for (const o of snap.rows) { const m = shopDay(o.invoicedDate).slice(0, 7); if (m) by.set(m, [...(by.get(m) ?? []), o]); }
  const sum = (orders: Row[]) => { const p = profitOf(orders, s, []); return { invoices: orders.length, sales: p.sales, gross: p.gross === undefined ? null : r2(Number(p.gross)),
    unpaid: r2(orders.filter((o) => o.paid !== true).reduce((n, o) => n + cents(o.totalCostCents), 0)) }; };
  const today = shopDay(new Date().toISOString()), week = shopDay(new Date(Date.now() - 6 * 86400_000).toISOString());
  return { asOf: snap.at, ordersMaybeMissing: snap.maybeMissing, months: Object.fromEntries([...by].sort().slice(-months).map(([m, o]) => [m, sum(o)])),
    last7Days: sum(snap.rows.filter((o) => { const d = shopDay(o.invoicedDate); return d >= week && d <= today; })), overheadMonthly: s.overheadMonthly };
}

function profitOf(orders: Row[], s: GoalSettings, working: Array<{ id: string; name: string }>): Row {
  let labourSales = 0, labourDiscount = 0, partsSales = 0, partsCost = 0, partsProfit = 0, tiresSales = 0, tiresProfit = 0, subProfit = 0, supplies = 0, discounts = 0, sales = 0;
  for (const o of orders) {
    const p = (o.profitability ?? {}) as Row, L = (p.labor ?? {}) as Row, P = (p.parts ?? {}) as Row, T = (p.tires ?? {}) as Row, U = (p.subcontracts ?? {}) as Row;
    labourSales += cents(L.retailCents); labourDiscount += cents(L.discountCents);
    partsSales += cents(P.retailCents) - cents(P.discountCents); partsCost += cents(P.wholesaleCents); partsProfit += cents(P.profitCents);
    tiresSales += cents(T.retailCents) - cents(T.discountCents); tiresProfit += cents(T.profitCents); subProfit += cents(U.profitCents);
    supplies += cents(o.shopSuppliesCents); discounts += cents(p.totalDiscountCents); sales += cents(o.totalCostCents) - taxOf(o);
  }
  // Labour is counted at its sale price; the real cost of labour is the techs' pay for the day (below), not Shopmonkey's labour cost field.
  const labour = labourSales - labourDiscount;
  const wages = working.map((m) => ({ id: m.id, name: m.name, wage: s.wages[m.id] ?? s.defaultWage, cost: (s.wages[m.id] ?? s.defaultWage) * s.paidHours }));
  const techPay = wages.reduce((n, w) => n + w.cost, 0), overhead = s.overheadMonthly / s.workDays;
  const gross = labour + partsProfit + tiresProfit + subProfit + supplies;
  const net = gross - techPay - overhead, r2 = (n: number) => Math.round(n * 100) / 100;
  // Discounts not tied to labour/parts/tires (order-level) come off too.
  const otherDiscount = Math.max(0, discounts - labourDiscount - orders.reduce((n, o) => { const p = (o.profitability ?? {}) as Row; return n + cents(((p.parts ?? {}) as Row).discountCents) + cents(((p.tires ?? {}) as Row).discountCents); }, 0));
  return {
    invoices: orders.length, sales: r2(sales), labour: r2(labour), partsSales: r2(partsSales), partsCost: r2(partsCost), partsProfit: r2(partsProfit),
    partsMargin: partsSales > 0 ? Math.round(1000 * partsProfit / partsSales) / 10 : 0, tiresSales: r2(tiresSales), tiresProfit: r2(tiresProfit), subcontractProfit: r2(subProfit), supplies: r2(supplies),
    otherDiscount: r2(otherDiscount), techPay: r2(techPay), overhead: r2(overhead), gross: r2(gross - otherDiscount), net: r2(net - otherDiscount),
    goal: s.profitGoal, leftToGoal: r2(Math.max(0, s.profitGoal - (net - otherDiscount))), wages, overheadSet: s.overheadMonthly > 0,
    list: orders.map((o) => ({ number: str(o.number), vehicle: str(o.generatedVehicleName), total: r2(cents(o.totalCostCents)), profit: r2(cents(((o.profitability ?? {}) as Row).totalProfitCents)) })),
  };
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
  // Who is on the clock right now, so the office can nudge anyone who forgot.
  const clocks = new Map<string, Row>();
  try {
    const ids = people.map((m) => m.id);
    const open = ids.length ? rows(await shopmonkeyRequest<Row[]>('POST', '/timesheet/search', { where: { technicianId: { in: ids }, inProgress: { equals: true } }, limit: 50 })) : [];
    for (const t of open) {
      const id = str(t.technicianId); if (!ids.includes(id) || t.clockOut || t.inProgress === false) continue;
      if (clocks.has(id) && str(clocks.get(id)!.since) > str(t.clockIn)) continue;
      const o = t.orderId ? await getOrder(str(t.orderId)).catch(() => undefined) : undefined;
      clocks.set(id, { since: t.clockIn, number: o ? str(o.number) : '', vehicle: o ? str(o.generatedVehicleName) : '' });
    }
  } catch { /* the board still works without clock status */ }
  let profit: Row, invoiced: Row | null = null;
  try {
    const inv = await invoicedOn(from, to, orderIds); profit = { ...profitOf(inv.orders, s, working), complete: inv.complete };
    // The shop's progress: labour on every order invoiced today (Shopmonkey's labour sale, after labour discounts).
    invoiced = { labour: Number(profit.labour), invoices: inv.orders.length, complete: inv.complete,
      list: inv.orders.map((o) => { const L = (((o.profitability ?? {}) as Row).labor ?? {}) as Row;
        return { number: str(o.number), vehicle: str(o.generatedVehicleName), labour: Math.round(100 * (cents(L.retailCents) - cents(L.discountCents))) / 100 }; })
        .sort((a, b) => b.labour - a.labour) };
  } catch (e) { profit = { error: (e as Error).message }; }
  const goal = working.length * s.perTech, goalHours = goal / s.rate, r2 = (n: number) => Math.round(n * 100) / 100;
  if (invoiced) Object.assign(invoiced, { hours: r2(Number(invoiced.labour) / s.rate), leftToGoal: r2(Math.max(0, goal - Number(invoiced.labour))), pct: goal > 0 ? Math.round(100 * Number(invoiced.labour) / goal) : 0 });
  return {
    date, rate: s.rate, perTech: s.perTech, minPerTech: s.minPerTech, techsWorking: working.length,
    goal, minimum: working.length * s.minPerTech, goalHours: r2(goalHours),
    done: r2(shop.done), doneHours: r2(shop.doneHours), leftToGoal: r2(Math.max(0, goal - shop.done)), hoursLeft: r2(Math.max(0, (goal - shop.done) / s.rate)),
    booked: r2(shop.booked), pending: r2(shop.pending), unassigned: r2(unassigned),
    // How many more hours need booking (beyond what's done and what's on today's cars) to reach the goal.
    toBook: r2(Math.max(0, goalHours - shop.doneHours - shop.booked)),
    orders: orderIds.length,
    techs: people.map((m) => { const t = per.get(m.id) ?? blank(); return { id: m.id, name: m.name, off: off.has(m.id) && !t.done, done: r2(t.done), doneHours: r2(t.doneHours), booked: r2(t.booked), pending: r2(t.pending),
      pct: Math.round(100 * t.done / s.perTech), hitMinimum: t.done >= s.minPerTech, hitGoal: t.done >= s.perTech, clock: clocks.get(m.id) ?? null }; })
      .sort((a, b) => Number(a.off) - Number(b.off) || b.done - a.done || b.booked - a.booked),
    invoiced, profit,
    updated: new Date().toISOString(),
  };
}
