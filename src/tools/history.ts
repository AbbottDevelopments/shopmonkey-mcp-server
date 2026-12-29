// Job history index: every service on every past invoice, searchable by job and vehicle.
//
// Shopmonkey has no search across services (they only come back per order), so
// a live search would mean one API call per invoice. Instead the index is built
// once in the background when the server starts and refreshed every 6 hours;
// find_past_jobs then searches memory.
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, shopmonkeyRequestWithMeta, sanitizePathParam } from '../client.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';

type Row = Record<string, unknown>;

export interface PastLabor { name: string; hours: number; rateDollars: number }
export interface PastPart { name: string; partNumber?: string; quantity: number; priceDollars: number; costDollars: number }
export interface PastJob {
  orderId: string;
  orderNumber: string;
  invoicedDate: string;
  vehicle: string;
  service: string;
  labors: PastLabor[];
  parts: PastPart[];
  laborHours: number;
  subtotalDollars: number; // labor + parts + fees + tires + subcontracts, before discount and tax
  discountDollars: number;
  text: string;            // normalized search text
}

/** One part or tire line from any order (estimate, repair order or invoice): the shop's real supplier prices. */
export interface PriceLine {
  kind: 'part' | 'tire';
  name: string;
  partNumber?: string;
  size?: string;          // tires, canonical e.g. 235/40R19
  vendor?: string;
  costDollars: number;    // per unit, what the shop paid
  priceDollars: number;   // per unit, what the customer was charged
  quantity: number;
  date: string;           // YYYY-MM-DD (invoiced, else updated/created)
  orderNumber: string;
  status: string;
  vehicle: string;
  text: string;           // normalized search text
}

type State = 'empty' | 'building' | 'ready' | 'error';

// Per-order cache kept on the volume: an order whose updatedDate hasn't changed is not read again,
// so a restart or refresh costs a few list calls instead of ~1,400 service reads.
type CachedOrder = { /** Our copy, for when a scan skips it. */ o?: Row; u: string; n?: string; jobs: PastJob[]; parts: PriceLine[] };
let orderCache = new Map<string, CachedOrder>();
const cacheFile = () => (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'history-cache.json') : '');
async function saveCache(): Promise<void> {
  const f = cacheFile();
  if (!f) return;
  try {
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await fsp.writeFile(`${f}.tmp`, JSON.stringify(Object.fromEntries(orderCache)));
    await fsp.rename(`${f}.tmp`, f);
  } catch { /* the cache is only a speed-up */ }
}
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

const orderNumbers = new Map<string, string>();
/** A slim copy of every order from the last scan, for the tech tool's recent list and search. */
export interface SlimOrder { id: string; number: string; status: string; customer: string; vehicle: string; created: string; updated: string; hours: number; deleted?: boolean }
let orderList: SlimOrder[] = [];
export function slimOrder(o: Row): SlimOrder {
  return { id: String(o.id), number: String(o.number ?? ''), status: String(o.status ?? ''), customer: String(o.generatedCustomerName ?? ''), vehicle: String(o.generatedVehicleName ?? ''),
    created: String(o.createdDate ?? ''), updated: String(o.updatedDate ?? o.createdDate ?? ''), hours: Number(o.totalLaborHours ?? 0), deleted: o.deleted === true || undefined };
}
function setOrderList(orders: Row[]): void { orderList = orders.filter((o) => o.id !== undefined).map(slimOrder); }
/** What each invoice was worth, from the last full scan: money only, nothing that says whose it is. */
let invoiceMoney: { at: string; orders: number; maybeMissing: number | null; rows: Row[] } | undefined;
const MONEY = ['id', 'invoicedDate', 'status', 'paid', 'totalCostCents', 'taxCents', 'gstCents', 'pstCents', 'hstCents', 'shopSuppliesCents', 'profitability'];
function setInvoiceMoney(orders: Row[], maybeMissing: number | null = null): void {
  invoiceMoney = { at: new Date().toISOString(), orders: orders.length, maybeMissing, rows: orders.filter((o) => o.deleted !== true && o.invoicedDate).map((o) => Object.fromEntries(MONEY.map((k) => [k, o[k]]))) };
}
export function invoiceMoneySnapshot(): typeof invoiceMoney { return invoiceMoney; }
export function _setInvoiceMoney(orders?: Row[]): void { if (orders) setInvoiceMoney(orders); else invoiceMoney = undefined; }
/** The shop's own calendar day for a moment, so a late-afternoon invoice on the 31st stays in its month. */
export function shopDay(x: unknown): string { const t = Date.parse(String(x ?? '')); return Number.isNaN(t) ? '' : new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Vancouver' }); }
export function orderListSnapshot(): SlimOrder[] { return orderList; }
export function _setOrderList(list: SlimOrder[]): void { orderList = list; }
/** Order id for an order number, from the last full scan of orders (empty until the index has been built once). */
export function orderIdForNumber(n: string): string | undefined { return orderNumbers.get(n); }
const index: { jobs: PastJob[]; parts: PriceLine[]; state: State; builtAt?: string; startedAt?: string; invoices: number; invoicesDone: number; ordersRead?: number; ordersSeen?: number; pass?: number; passes?: number; error?: string } = {
  jobs: [],
  parts: [],
  state: 'empty',
  invoices: 0,
  invoicesDone: 0,
};

const MAX_ORDERS = 50_000;
const PAGE = 100;
const MAX_PASSES = 8;
const BATCH = 3;          // Shopmonkey rate-limits hard (429s at 25 at once); stay gentle so estimates stay fast
const BATCH_GAP_MS = 400;
const REFRESH_MS = 6 * 60 * 60 * 1000;
const SOON_MS = 30 * 60 * 1000; // while scans still turn up orders we hadn't seen

const cents = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const dollars = (c: number) => Math.round(c) / 100;

export function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/r\s*&\s*r|r\s*\/\s*r|re\s*&\s*re|remove (?:and|&) replace/g, ' replace ')
    .replace(/[^a-z0-9.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP = new Set(['and', 'the', 'a', 'an', 'of', 'for', 'to', 'on', 'with', 'job', 'service', 'labor', 'labour', 'r', 'rr']);
const SYN: Record<string, string> = {
  pads: 'pad', rotors: 'rotor', brakes: 'brake', plugs: 'plug', filters: 'filter', belts: 'belt', tires: 'tire', tyres: 'tire', tyre: 'tire',
  fluids: 'fluid', change: 'change', changes: 'change', replacement: 'replace', replaced: 'replace', install: 'replace', installation: 'replace',
  front: 'front', rear: 'rear', trans: 'transmission', tranny: 'transmission', atf: 'transmission', coolant: 'coolant', antifreeze: 'coolant',
  diag: 'diagnose', diagnosis: 'diagnose', diagnostic: 'diagnose', diagnostics: 'diagnose', inspect: 'inspection',
};

export function tokens(q: string): string[] {
  const out: string[] = [];
  for (const raw of normalize(q).split(' ')) {
    if (!raw || STOP.has(raw)) continue;
    const t = SYN[raw] ?? (raw.length > 3 && raw.endsWith('s') ? raw.slice(0, -1) : raw);
    out.push(...t.split(' '));
  }
  return [...new Set(out)];
}

/** Tire size in any common form (235/40/19, 235/40R19, 235 40 19, 2354019, LT245/75R16) to 235/40R19. */
export function tireSize(s: unknown): string | undefined {
  const m = String(s ?? '').match(/(?:^|[^0-9])(\d{3})\s*[\/x\- ]?\s*(\d{2})\s*(?:[zZ]?[rR]|\/|-|\s)?\s*(\d{2})(?:[^0-9]|$)/);
  return m ? `${m[1]}/${m[2]}R${m[3]}` : undefined;
}
const pn = (s: unknown) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export function toPriceLines(order: Row, svc: Row): PriceLine[] {
  const base = {
    date: String(order.invoicedDate ?? order.updatedDate ?? order.createdDate ?? '').slice(0, 10),
    orderNumber: String(order.number ?? ''),
    status: String(order.status ?? ''),
    vehicle: String(order.generatedVehicleName ?? ''),
  };
  const vendorOf = (x: Row) => {
    const v = x.vendor as Row | string | undefined;
    return typeof v === 'string' ? v : typeof v?.name === 'string' ? v.name : undefined;
  };
  const out: PriceLine[] = [];
  const add = (kind: 'part' | 'tire', x: Row) => {
    const name = String(x.name ?? '').trim();
    const cost = cents(x.wholesaleCostCents), price = cents(x.retailCostCents);
    if (!name || (!cost && !price)) return;
    const brand = typeof x.brand === 'string' ? x.brand : typeof (x.brand as Row)?.name === 'string' ? String((x.brand as Row).name) : '';
    const size = kind === 'tire' ? (tireSize(x.size) ?? tireSize(name)) : tireSize(name);
    const partNumber = typeof x.partNumber === 'string' && x.partNumber.trim() ? x.partNumber.trim() : undefined;
    const vendor = vendorOf(x);
    const sizes = [tireSize(x.size), tireSize(name)].filter(Boolean).join(' ');
    out.push({
      kind, name, partNumber, size, vendor,
      costDollars: dollars(cost), priceDollars: dollars(price),
      quantity: typeof x.quantity === 'number' ? x.quantity : 1,
      ...base,
      text: ' ' + [...tokens(`${name} ${brand} ${vendor ?? ''}`), ...(partNumber ? [pn(partNumber).toLowerCase()] : []), ...sizes.split(' ').filter(Boolean).map((z) => z.toLowerCase())].join(' ') + ' ',
    });
  };
  for (const p of (Array.isArray(svc.parts) ? svc.parts : []) as Row[]) add('part', p);
  for (const t of (Array.isArray(svc.tires) ? svc.tires : []) as Row[]) add('tire', t);
  return out;
}

export function toPastJob(order: Row, svc: Row): PastJob | undefined {
  if (svc.deferredDate || svc.deferredReason || svc.hidden === true) return undefined; // declined / not done
  const labors: PastLabor[] = (Array.isArray(svc.labors) ? (svc.labors as Row[]) : []).map((l) => ({
    name: String(l.name ?? ''),
    hours: typeof l.hours === 'number' ? l.hours : 0,
    rateDollars: dollars(cents(l.rateCents)),
  }));
  const parts: PastPart[] = (Array.isArray(svc.parts) ? (svc.parts as Row[]) : []).map((p) => ({
    name: String(p.name ?? ''),
    partNumber: typeof p.partNumber === 'string' && p.partNumber ? p.partNumber : undefined,
    quantity: typeof p.quantity === 'number' ? p.quantity : 0,
    priceDollars: dollars(cents(p.retailCostCents)),
    costDollars: dollars(cents(p.wholesaleCostCents)),
  }));
  const subtotal = cents(svc.calculatedLaborCents) + cents(svc.calculatedPartsCents) + cents(svc.calculatedFeeCents)
    + cents(svc.calculatedTiresCents) + cents(svc.calculatedSubcontractsCents);
  const service = String(svc.name ?? '');
  const vehicle = String(order.generatedVehicleName ?? '');
  return {
    orderId: String(order.id ?? ''),
    orderNumber: String(order.number ?? ''),
    invoicedDate: String(order.invoicedDate ?? order.createdDate ?? '').slice(0, 10),
    vehicle,
    service,
    labors,
    parts,
    laborHours: Math.round(labors.reduce((s, l) => s + l.hours, 0) * 100) / 100,
    subtotalDollars: dollars(subtotal),
    discountDollars: dollars(cents(svc.calculatedDiscountCents)),
    text: ' ' + tokens([service, ...labors.map((l) => l.name), ...parts.map((p) => p.name)].join(' ')).join(' ') + ' ',
  };
}

/**
 * Every order in the shop. GET /order does not keep a stable order between
 * pages (two neighbouring pages were seen sharing 62 of 100 orders), so one pass
 * of limit/skip paging misses many orders. Page through repeatedly, collecting
 * unique ids, until a whole pass adds (almost) nothing new or the reported total
 * is reached. Short pages are not treated as the end; only an empty page is.
 */
export async function fetchAllOrders(onProgress?: (unique: number, pass: number) => void): Promise<{ orders: Row[]; passes: number; total?: number }> {
  const byId = new Map<string, Row>();
  let total: number | undefined;
  let passes = 0;
  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    passes = pass;
    const before = byId.size;
    for (let skip = 0; skip < MAX_ORDERS; skip += PAGE) {
      const { data, meta } = await shopmonkeyRequestWithMeta<Row[]>('GET', '/order', undefined, { limit: String(PAGE), skip: String(skip) });
      if (typeof meta?.total === 'number') total = meta.total;
      if (!Array.isArray(data) || data.length === 0) break;
      for (const o of data) if (o && o.id !== undefined) byId.set(String(o.id), o);
      onProgress?.(byId.size, pass);
      if (total !== undefined && skip + PAGE >= total) break;
    }
    const added = byId.size - before;
    if (total !== undefined && byId.size >= total) break;
    if (pass > 1 && added <= Math.max(2, byId.size * 0.002)) break;
  }
  return { orders: [...byId.values()], passes, total };
}

/**
 * Orders known from earlier scans that this scan skipped, so an order once seen is never lost. An invoice that was paid
 * a while ago comes from our own copy; the rest are read again one by one.
 */
const COPY = [...MONEY, 'number', 'generatedCustomerName', 'generatedVehicleName', 'createdDate', 'updatedDate', 'totalLaborHours'];
const copyOf = (o: Row): Row => Object.fromEntries(COPY.map((k) => [k, o[k]]));
export async function recoverMissed(known: Map<string, { o?: Row }>, scanned: Row[]): Promise<{ orders: Row[]; unread: string[]; read: number }> {
  const ids = new Set(scanned.map((o) => String(o.id))), orders: Row[] = [], unread: string[] = [], ask: string[] = [];
  for (const [id, c] of known) {
    if (ids.has(id)) continue;
    if (c.o && c.o.status === 'Invoice' && c.o.paid === true && Date.now() - Date.parse(String(c.o.invoicedDate)) > 14 * 86400_000) orders.push(c.o); else ask.push(id);
  }
  for (let i = 0; i < ask.length; i += BATCH) {
    await Promise.all(ask.slice(i, i + BATCH).map(async (id) => {
      try { const o = await shopmonkeyRequest<Row>('GET', `/order/${sanitizePathParam(id)}`); if (o?.id !== undefined) orders.push(o); }
      catch (e) { if (!/\b404\b|not.?found/i.test((e as Error).message)) unread.push(id); } // gone from the shop is fine; anything else is tried again next time
    }));
    if (i + BATCH < ask.length) await sleepMs(BATCH_GAP_MS);
  }
  return { orders, unread, read: ask.length };
}

/** Order numbers run on, so a gap is an order we haven't seen (or one that was deleted). A big jump is a renumbering, not a gap. */
export function numberGaps(orders: Row[]): number {
  const n = [...new Set(orders.map((o) => Number(o.number)).filter((x) => Number.isInteger(x) && x > 0))].sort((a, b) => a - b);
  return n.reduce((gaps, x, i) => { const jump = i ? x - n[i - 1] - 1 : 0; return gaps + (jump <= 50 ? jump : 0); }, 0);
}

/** Rebuild the index from every invoice. Safe to call while a build runs (it is ignored). */
export async function buildHistoryIndex(): Promise<void> {
  if (index.state === 'building') return;
  index.state = 'building';
  index.startedAt = new Date().toISOString();
  index.error = undefined;
  index.invoicesDone = 0;
  const jobs: PastJob[] = [];
  try {
    const { orders, passes } = await fetchAllOrders((unique, pass) => { index.ordersSeen = unique; index.pass = pass; });
    const known = new Map(orderCache), again = await recoverMissed(known, orders), young = Date.now() - 2 * 86400_000;
    orders.push(...again.orders);
    // Once a whole scan turns up nothing old that we hadn't seen, what gaps are left are deleted orders.
    const found = orders.filter((o) => !known.has(String(o.id)) && o.deleted !== true && !(Date.parse(String(o.createdDate)) > young)).length;
    const settled = known.size > 0 && found <= 1 && !again.unread.length, gaps = numberGaps(orders);
    scanAgain = !settled;
    process.stdout.write(`orders ${JSON.stringify({ all: orders.length, skippedByTheScan: again.orders.length, readAgain: again.read, unread: again.unread.length, newlyFound: found, gaps, settled })}\n`);
    for (const o of orders) if (o.number !== undefined && o.id !== undefined) orderNumbers.set(String(o.number), String(o.id));
    setOrderList(orders); setInvoiceMoney(orders, settled ? 0 : gaps);
    index.ordersSeen = orders.length;
    index.passes = passes;
    // Jobs come from invoices only; supplier prices come from every order (estimates and repair orders
    // carry parts ordered through PartsTech/Nexpart and tires entered from supplier portals).
    const live = orders.filter((o) => o.deleted !== true);
    index.invoices = live.filter((o) => o.status === 'Invoice').length;
    const parts: PriceLine[] = [];
    const fresh = new Map<string, CachedOrder>();
    const toRead: Row[] = [];
    for (const id of again.unread) { const c = orderCache.get(id)!; fresh.set(id, c); jobs.push(...c.jobs); parts.push(...c.parts); }
    for (const o of live) {
      const c = orderCache.get(String(o.id));
      if (c && c.u === String(o.updatedDate ?? '')) { c.o = copyOf(o); fresh.set(String(o.id), c); jobs.push(...c.jobs); parts.push(...c.parts); }
      else toRead.push(o);
    }
    index.invoicesDone = live.length - toRead.length;
    for (let i = 0; i < toRead.length; i += BATCH) {
      const batch = toRead.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(async (o) => {
        try {
          const svcs = await shopmonkeyRequest<Row[]>('GET', `/order/${sanitizePathParam(String(o.id))}/service`);
          const list = Array.isArray(svcs) ? svcs : [];
          const r: CachedOrder = {
            u: String(o.updatedDate ?? ''), o: copyOf(o), n: o.number !== undefined ? String(o.number) : undefined,
            jobs: o.status === 'Invoice' ? list.map((s) => toPastJob(o, s)).filter((j): j is PastJob => !!j) : [],
            parts: list.flatMap((s) => toPriceLines(o, s)),
          };
          fresh.set(String(o.id), r);
          return r;
        } catch {
          return { u: '', jobs: [], parts: [] }; // one bad order should not sink the whole build; retried next time
        }
      }));
      for (const r of results) { jobs.push(...r.jobs); parts.push(...r.parts); }
      index.invoicesDone += batch.length;
      index.ordersRead = index.invoicesDone;
      // Let searches see progress while the build runs.
      if (index.jobs.length === 0) index.jobs = jobs.slice();
      if (i % 60 === 0) { orderCache = new Map([...orderCache, ...fresh]); void saveCache(); }
      await sleepMs(BATCH_GAP_MS);
    }
    orderCache = fresh;
    void saveCache();
    jobs.sort((a, b) => b.invoicedDate.localeCompare(a.invoicedDate));
    parts.sort((a, b) => b.date.localeCompare(a.date));
    index.jobs = jobs;
    index.parts = parts;
    index.state = 'ready';
    index.builtAt = new Date().toISOString();
    process.stderr.write(`Job history index ready: ${jobs.length} jobs from ${index.invoices} invoices, ${parts.length} part/tire prices\n`);
  } catch (e) {
    index.state = index.jobs.length ? 'ready' : 'error';
    index.error = e instanceof Error ? e.message : String(e);
    process.stderr.write(`Job history index failed: ${index.error}\n`);
  }
}

let scanAgain = false;
let timer: ReturnType<typeof setInterval> | undefined;
/** Load the saved per-order cache so searches work right after a restart. */
function loadCache(): void {
  const f = cacheFile();
  if (!f) return;
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as Record<string, CachedOrder>;
    orderCache = new Map(Object.entries(raw));
    const jobs: PastJob[] = [], parts: PriceLine[] = [];
    for (const [id, c] of orderCache) { jobs.push(...c.jobs); parts.push(...c.parts); if (c.n) orderNumbers.set(c.n, id); }
    jobs.sort((a, b) => b.invoicedDate.localeCompare(a.invoicedDate));
    parts.sort((a, b) => b.date.localeCompare(a.date));
    if (jobs.length) { index.jobs = jobs; index.parts = parts; index.state = 'ready'; index.builtAt = 'cache'; }
  } catch { /* no cache yet */ }
}
/** Called once by the HTTP server at startup. */
export function startHistoryIndex(): void {
  if (process.env.HISTORY_INDEX === 'off' || timer) return;
  loadCache();
  const run = () => void buildHistoryIndex().then(() => { if (scanAgain) { scanAgain = false; setTimeout(run, SOON_MS).unref?.(); } });
  run();
  timer = setInterval(run, REFRESH_MS);
  timer.unref?.();
}

/** Test hook. */
export function _setHistory(jobs: PastJob[], state: State = 'ready', parts: PriceLine[] = []): void {
  if (state === 'empty') orderCache = new Map();
  index.jobs = jobs;
  index.parts = parts;
  index.state = state;
  index.builtAt = new Date().toISOString();
}

function stats(nums: number[]) {
  const v = nums.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!v.length) return undefined;
  const mid = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  const r = (n: number) => Math.round(n * 100) / 100;
  return { min: r(v[0]), median: r(mid), max: r(v[v.length - 1]), count: v.length };
}

export function searchJobs(query: string, vehicle: { year?: number; make?: string; model?: string }, limit: number) {
  const q = tokens(query);
  if (!q.length) return { error: 'query has no searchable words' };
  const scored = index.jobs
    .map((j) => ({ j, hit: q.filter((t) => j.text.includes(` ${t} `)).length }))
    .filter((x) => x.hit / q.length >= (q.length <= 2 ? 1 : 0.75))
    .sort((a, b) => b.hit - a.hit || b.j.invoicedDate.localeCompare(a.j.invoicedDate));

  const vehOk = (v: string) => {
    const s = v.toLowerCase();
    return (!vehicle.year || s.includes(String(vehicle.year)))
      && (!vehicle.make || s.includes(vehicle.make.toLowerCase()))
      && (!vehicle.model || s.includes(vehicle.model.toLowerCase()));
  };
  const hasVehicle = Boolean(vehicle.year || vehicle.make || vehicle.model);
  const sameVehicle = hasVehicle ? scored.filter((x) => vehOk(x.j.vehicle)) : scored;
  // Same make/model in any year is a useful fallback when the exact year has no history.
  const sameModel = hasVehicle && vehicle.year && sameVehicle.length === 0
    ? scored.filter((x) => vehOk(x.j.vehicle.replace(/\b(19|20)\d{2}\b/g, '') + ` ${vehicle.year}`))
    : [];
  const pool = sameVehicle.length ? sameVehicle : sameModel.length ? sameModel : scored;
  const matchLevel = !hasVehicle ? 'all vehicles' : sameVehicle.length ? 'this vehicle' : sameModel.length ? 'same make/model, other years' : 'other vehicles only';

  const jobs = pool.map((x) => x.j);
  const partCount = new Map<string, { name: string; times: number; qty: number[]; price: number[]; cost: number[] }>();
  for (const j of jobs) for (const p of j.parts) {
    const k = normalize(p.name);
    const e = partCount.get(k) ?? { name: p.name, times: 0, qty: [], price: [], cost: [] };
    e.times++; e.qty.push(p.quantity); e.price.push(p.priceDollars); e.cost.push(p.costDollars);
    partCount.set(k, e);
  }
  // Jobs this shop usually did on the same invoice: candidates for recommended add-ons.
  const orderIds = new Set(jobs.map((j) => j.orderId));
  const matchedServices = new Set(jobs.map((j) => normalize(j.service)));
  const together = new Map<string, { name: string; times: number; hours: number[]; subtotal: number[] }>();
  for (const j of index.jobs) {
    if (!orderIds.has(j.orderId)) continue;
    const k = normalize(j.service).replace(/ and \d+ more$/, '');
    if (matchedServices.has(normalize(j.service))) continue;
    const e = together.get(k) ?? { name: j.service.replace(/ and \d+ More$/i, ''), times: 0, hours: [], subtotal: [] };
    e.times++; e.hours.push(j.laborHours); e.subtotal.push(j.subtotalDollars);
    together.set(k, e);
  }
  const oftenDoneWith = [...together.values()]
    .filter((e) => e.times >= 2 || orderIds.size < 5)
    .sort((a, b) => b.times - a.times)
    .slice(0, 6)
    .map((e) => ({ job: e.name, onSameInvoice: e.times, ofInvoices: orderIds.size, laborHours: stats(e.hours), subtotalDollars: stats(e.subtotal) }));

  return {
    query,
    matchLevel,
    matches: jobs.length,
    totalMatchesAnyVehicle: scored.length,
    summary: jobs.length ? {
      laborHours: stats(jobs.map((j) => j.laborHours)),
      laborRateDollars: stats(jobs.flatMap((j) => j.labors.map((l) => l.rateDollars))),
      jobSubtotalDollars: stats(jobs.map((j) => j.subtotalDollars)),
      commonParts: [...partCount.values()].sort((a, b) => b.times - a.times).slice(0, 6).map((p) => ({
        name: p.name, usedOnJobs: p.times, quantity: stats(p.qty), priceDollars: stats(p.price), costDollars: stats(p.cost),
      })),
    } : undefined,
    oftenDoneWith,
    examples: jobs.slice(0, limit).map(({ text: _t, ...rest }) => rest),
  };
}

export function searchPartPrices(query: string, opts: { vendor?: string; kind?: 'part' | 'tire'; limit?: number } = {}) {
  const size = tireSize(query);
  const words = tokens(query.replace(/(\d{3})\s*[\/x\- ]?\s*(\d{2})\s*(?:[zZ]?[rR]|\/|-|\s)?\s*(\d{2})/, ' '));
  const nums = (query.match(/[A-Za-z0-9-]*\d[A-Za-z0-9-]*/g) ?? []).map(pn).filter((x) => x.length >= 4);
  const vendor = opts.vendor?.toLowerCase();
  type Hit = { l: PriceLine; score: number };
  const hits: Hit[] = [];
  for (const l of index.parts) {
    if (opts.kind && l.kind !== opts.kind) continue;
    if (vendor && !(l.vendor ?? '').toLowerCase().includes(vendor) && !l.name.toLowerCase().includes(vendor)) continue;
    if (size && !l.text.includes(` ${size.toLowerCase()} `)) continue;
    let score = size ? 2 : 0;
    const lpn = l.partNumber ? pn(l.partNumber) : '';
    for (const n of nums) if (lpn && (lpn === n || lpn.includes(n) || n.includes(lpn))) score += 4;
    let hit = 0;
    for (const w of words) if (l.text.includes(` ${w} `)) hit++;
    score += hit;
    const need = nums.length && score >= 4 ? 0 : words.length <= 2 ? words.length : Math.ceil(words.length * 0.6);
    if (score > 0 && hit >= need) hits.push({ l, score });
  }
  // Group the same item from the same supplier; newest first within a group.
  const groups = new Map<string, { score: number; lines: PriceLine[] }>();
  for (const h of hits) {
    const key = `${h.l.kind}|${h.l.partNumber ? pn(h.l.partNumber) : normalize(h.l.name)}|${h.l.size ?? ''}|${(h.l.vendor ?? '').toLowerCase()}`;
    const g = groups.get(key) ?? { score: 0, lines: [] };
    g.score = Math.max(g.score, h.score); g.lines.push(h.l); groups.set(key, g);
  }
  const rows = [...groups.values()].map((g) => {
    g.lines.sort((a, b) => b.date.localeCompare(a.date));
    const last = g.lines[0];
    const costs = g.lines.map((x) => x.costDollars).filter((n) => n > 0);
    return {
      item: last.name, kind: last.kind, partNumber: last.partNumber, size: last.size, supplier: last.vendor ?? 'not recorded',
      latestCostDollars: last.costDollars || undefined, latestPriceDollars: last.priceDollars || undefined,
      lastSeen: last.date, lastOrder: last.orderNumber, lastVehicle: last.vehicle || undefined,
      timesSeen: g.lines.length,
      costRangeDollars: costs.length > 1 ? { min: Math.min(...costs), max: Math.max(...costs) } : undefined,
      _score: g.score,
    };
  });
  rows.sort((a, b) => b._score - a._score || b.lastSeen.localeCompare(a.lastSeen));
  const limit = Math.min(Math.max(opts.limit ?? 8, 1), 25);
  return { query, tireSize: size, matches: rows.length, results: rows.slice(0, limit).map(({ _score, ...r }) => r) };
}

export const definitions: Tool[] = [
  {
    name: 'find_past_jobs',
    description:
      'Search every past invoice for a job, to price new work the way this shop has actually charged it. ' +
      'Give the job in plain words (e.g. "front brake pads and rotors", "timing belt", "0W20 oil change") and the vehicle year/make/model. ' +
      'Returns how many times it was done, labor hours (min/median/max), typical labor rate, job subtotal before tax, the parts usually used with quantities and prices, jobs often done on the same invoice (oftenDoneWith — add-on ideas), and recent example invoices. ' +
      'matchLevel says whether matches are for this exact vehicle, the same make/model in other years, or other vehicles only. Searches an index refreshed every 6 hours.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'The job in plain words' },
        year: { type: 'number' },
        make: { type: 'string' },
        model: { type: 'string' },
        limit: { type: 'number', description: 'How many example invoices to return (default 5, max 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'find_part_prices',
    description:
      "The shop's real supplier prices for a part or tire, from every estimate, repair order and invoice: latest cost and customer price per supplier, when and on which order it was last used. " +
      'Search by part number, description (e.g. "front brake pads Rogue", "oil filter"), or for tires by size and brand (e.g. "235/40R19 Linglong", "255/45/19 I-Link"). ' +
      'Prefer these costs over web prices; they are what the shop actually paid. Older than about 6 months: say so.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Part number, description, or tire size + brand' },
        supplier: { type: 'string', description: 'Only this supplier, e.g. "Worldpac", "West Can", "Safeway"' },
        kind: { type: 'string', enum: ['part', 'tire'] },
        limit: { type: 'number', description: 'Default 8, max 25' },
      },
      required: ['query'],
    },
  },
  {
    name: 'job_history_status',
    description: 'Show whether the past-invoice index is ready (jobs indexed, last built, build progress). Pass refresh: true to rebuild it now, e.g. after a lot of new invoices today.',
    inputSchema: {
      type: 'object' as const,
      properties: { refresh: { type: 'boolean', description: 'Start a rebuild now' } },
    },
  },
];

function statusPayload() {
  return {
    state: index.state,
    jobsIndexed: index.jobs.length,
    partPricesIndexed: index.parts.length,
    invoices: index.invoices || undefined,
    ordersScanned: index.ordersSeen,
    progress: index.state === 'building'
      ? (index.invoices ? `${index.invoicesDone}/${index.ordersSeen ?? '?'} orders read` : `listing orders: ${index.ordersSeen ?? 0} found (pass ${index.pass ?? 1})`)
      : undefined,
    builtAt: index.builtAt,
    error: index.error,
  };
}

export const handlers: ToolHandlerMap = {
  async find_past_jobs(args) {
    if (!args.query) return { content: [{ type: 'text', text: 'Error: query is required' }], isError: true };
    if (index.state === 'empty') {
      void buildHistoryIndex();
      return { content: [{ type: 'text', text: JSON.stringify({ ...statusPayload(), note: 'The job history index is starting to build (a few minutes). Try again shortly, or research the job instead.' }, null, 2) }] };
    }
    const limit = Math.min(Math.max(Number(args.limit ?? 5) || 5, 1), 20);
    const result = searchJobs(String(args.query), {
      year: args.year !== undefined ? Number(args.year) : undefined,
      make: typeof args.make === 'string' ? args.make : undefined,
      model: typeof args.model === 'string' ? args.model : undefined,
    }, limit);
    const partial = index.state === 'building' ? { note: `Index still building (${index.invoicesDone}/${index.invoices} invoices); results are partial.` } : {};
    return { content: [{ type: 'text', text: JSON.stringify({ ...result, ...partial }, null, 2) }] };
  },

  async find_part_prices(args) {
    if (!args.query) return { content: [{ type: 'text', text: 'Error: query is required' }], isError: true };
    if (index.state === 'empty') {
      void buildHistoryIndex();
      return { content: [{ type: 'text', text: JSON.stringify({ ...statusPayload(), note: 'The price history is starting to build (a few minutes). Try again shortly.' }, null, 2) }] };
    }
    const r = searchPartPrices(String(args.query), {
      vendor: typeof args.supplier === 'string' ? args.supplier : undefined,
      kind: args.kind === 'tire' || args.kind === 'part' ? args.kind : undefined,
      limit: args.limit !== undefined ? Number(args.limit) : undefined,
    });
    const partial = index.state === 'building' ? { note: `Price history still building; results are partial.` } : {};
    return { content: [{ type: 'text', text: JSON.stringify({ ...r, ...partial }, null, 2) }] };
  },

  async job_history_status(args) {
    if (args.refresh === true) void buildHistoryIndex();
    return { content: [{ type: 'text', text: JSON.stringify(statusPayload(), null, 2) }] };
  },
};
