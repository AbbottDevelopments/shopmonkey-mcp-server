// Job history index: every service on every past invoice, searchable by job and vehicle.
//
// Shopmonkey has no search across services (they only come back per order), so
// a live search would mean one API call per invoice. Instead the index is built
// once in the background when the server starts and refreshed every 24 hours;
// find_past_jobs then searches memory.
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, shopmonkeyRequestWithMeta, sanitizePathParam } from '../client.js';
import type { ToolHandlerMap } from '../types/tools.js';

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

type State = 'empty' | 'building' | 'ready' | 'error';

const index: { jobs: PastJob[]; state: State; builtAt?: string; startedAt?: string; invoices: number; invoicesDone: number; ordersSeen?: number; pass?: number; passes?: number; error?: string } = {
  jobs: [],
  state: 'empty',
  invoices: 0,
  invoicesDone: 0,
};

const MAX_ORDERS = 50_000;
const PAGE = 100;
const MAX_PASSES = 8;
const BATCH = 25;
const REFRESH_MS = 24 * 60 * 60 * 1000;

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
    index.ordersSeen = orders.length;
    index.passes = passes;
    const invoices = orders.filter((o) => o.status === 'Invoice' && o.deleted !== true);
    index.invoices = invoices.length;
    for (let i = 0; i < invoices.length; i += BATCH) {
      const batch = invoices.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(async (o) => {
        try {
          const svcs = await shopmonkeyRequest<Row[]>('GET', `/order/${sanitizePathParam(String(o.id))}/service`);
          return (Array.isArray(svcs) ? svcs : []).map((s) => toPastJob(o, s)).filter((j): j is PastJob => !!j);
        } catch {
          return []; // one bad order should not sink the whole build
        }
      }));
      for (const r of results) jobs.push(...r);
      index.invoicesDone = Math.min(i + BATCH, invoices.length);
      // Let searches see progress while the build runs.
      if (index.jobs.length === 0) index.jobs = jobs.slice();
    }
    jobs.sort((a, b) => b.invoicedDate.localeCompare(a.invoicedDate));
    index.jobs = jobs;
    index.state = 'ready';
    index.builtAt = new Date().toISOString();
    process.stderr.write(`Job history index ready: ${jobs.length} jobs from ${index.invoices} invoices\n`);
  } catch (e) {
    index.state = index.jobs.length ? 'ready' : 'error';
    index.error = e instanceof Error ? e.message : String(e);
    process.stderr.write(`Job history index failed: ${index.error}\n`);
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
/** Called once by the HTTP server at startup. */
export function startHistoryIndex(): void {
  if (process.env.HISTORY_INDEX === 'off' || timer) return;
  void buildHistoryIndex();
  timer = setInterval(() => void buildHistoryIndex(), REFRESH_MS);
  timer.unref?.();
}

/** Test hook. */
export function _setHistory(jobs: PastJob[], state: State = 'ready'): void {
  index.jobs = jobs;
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

export const definitions: Tool[] = [
  {
    name: 'find_past_jobs',
    description:
      'Search every past invoice for a job, to price new work the way this shop has actually charged it. ' +
      'Give the job in plain words (e.g. "front brake pads and rotors", "timing belt", "0W20 oil change") and the vehicle year/make/model. ' +
      'Returns how many times it was done, labor hours (min/median/max), typical labor rate, job subtotal before tax, the parts usually used with quantities and prices, jobs often done on the same invoice (oftenDoneWith — add-on ideas), and recent example invoices. ' +
      'matchLevel says whether matches are for this exact vehicle, the same make/model in other years, or other vehicles only. Searches an index refreshed every 24 hours.',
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
    invoices: index.invoices || undefined,
    ordersScanned: index.ordersSeen,
    progress: index.state === 'building'
      ? (index.invoices ? `${index.invoicesDone}/${index.invoices} invoices read` : `listing orders: ${index.ordersSeen ?? 0} found (pass ${index.pass ?? 1})`)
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

  async job_history_status(args) {
    if (args.refresh === true) void buildHistoryIndex();
    return { content: [{ type: 'text', text: JSON.stringify(statusPayload(), null, 2) }] };
  },
};
