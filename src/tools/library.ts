// Estimate library: every estimate Claude builds is logged here, the shop rates it
// (1-5) and says what should change, and Claude reads that feedback before
// building the next estimate for a similar job.
//
// Stored as one JSON file in DATA_DIR (default ./data). On Railway, mount a volume
// at /data and set DATA_DIR=/data, or the library is wiped on every redeploy.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { shopmonkeyRequest, sanitizePathParam } from '../client.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { tokens } from './history.js';

type Row = Record<string, unknown>;

export interface LibraryEntry {
  orderId: string;
  orderNumber?: string;
  createdAt: string;
  updatedAt: string;
  customer?: string;
  vehicle?: string;
  request?: string;         // what was asked for, in the shop's words
  summary?: string;         // how Claude built it: sources, assumptions
  sources?: string[];
  services: Array<{ name: string; recommended?: boolean; laborHours?: number; subtotalDollars?: number }>;
  totalDollars?: number;
  rating?: number;          // 1-5
  feedback?: string;        // what was good / bad
  changes?: string;         // what to do differently next time
  ratedAt?: string;
  ratedBy?: string;
}

const file = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'estimate-library.json');
const persistent = () => Boolean(process.env.DATA_DIR);

let cache: LibraryEntry[] | undefined;
let writing: Promise<void> = Promise.resolve();

export async function loadLibrary(): Promise<LibraryEntry[]> {
  if (cache) return cache;
  try {
    const raw = JSON.parse(await fs.readFile(file(), 'utf8'));
    cache = Array.isArray(raw?.entries) ? (raw.entries as LibraryEntry[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function save(): Promise<void> {
  const entries = cache ?? [];
  writing = writing.then(async () => {
    const f = file();
    await fs.mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ version: 1, entries }, null, 1));
    await fs.rename(tmp, f);
  });
  return writing;
}

/** Test hook. */
export function _resetLibrary(entries: LibraryEntry[] = []): void { cache = entries; }

const cents = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Read the order from Shopmonkey and add/refresh its library entry. */
export async function logEstimate(orderId: string, extra: { request?: string; summary?: string; sources?: string[] } = {}): Promise<LibraryEntry> {
  const id = sanitizePathParam(orderId);
  const order = await shopmonkeyRequest<Row>('GET', `/order/${id}`);
  let services: Row[] = [];
  try {
    const s = await shopmonkeyRequest<Row[]>('GET', `/order/${id}/service`);
    services = Array.isArray(s) ? s : [];
  } catch { /* keep the entry without service detail */ }

  const lib = await loadLibrary();
  const now = new Date().toISOString();
  const existing = lib.find((e) => e.orderId === orderId);
  const entry: LibraryEntry = {
    ...(existing ?? { createdAt: now }),
    orderId,
    orderNumber: order.number !== undefined ? String(order.number) : existing?.orderNumber,
    updatedAt: now,
    customer: typeof order.generatedCustomerName === 'string' ? order.generatedCustomerName : existing?.customer,
    vehicle: typeof order.generatedVehicleName === 'string' ? order.generatedVehicleName : existing?.vehicle,
    request: extra.request ?? existing?.request,
    summary: extra.summary ?? existing?.summary,
    sources: extra.sources ?? existing?.sources,
    services: services.map((s) => ({
      name: String(s.name ?? ''),
      recommended: s.recommended === true,
      laborHours: (Array.isArray(s.labors) ? (s.labors as Row[]) : []).reduce((n, l) => n + (typeof l.hours === 'number' ? l.hours : 0), 0),
      subtotalDollars: (cents(s.calculatedLaborCents) + cents(s.calculatedPartsCents) + cents(s.calculatedFeeCents)) / 100,
    })),
    totalDollars: typeof order.totalCostCents === 'number' ? order.totalCostCents / 100 : existing?.totalDollars,
  } as LibraryEntry;
  if (existing) Object.assign(existing, entry); else lib.unshift(entry);
  await save();
  return existing ?? entry;
}

function findEntry(lib: LibraryEntry[], args: Row): LibraryEntry | undefined {
  if (args.orderId) return lib.find((e) => e.orderId === String(args.orderId));
  if (args.orderNumber !== undefined) return lib.find((e) => e.orderNumber === String(args.orderNumber));
  return undefined;
}

function storageNote() {
  return persistent() ? undefined : 'Library storage is temporary (DATA_DIR not set): add a Railway volume at /data and set DATA_DIR=/data so ratings survive redeploys.';
}

function json(payload: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

export const definitions: Tool[] = [
  {
    name: 'log_estimate',
    description: 'Save an estimate to the estimate library so the shop can rate it. create_estimate does this automatically; use this for estimates built another way, or to add the request and a summary of how it was priced (sources, assumptions).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string' },
        request: { type: 'string', description: 'What the shop asked for, in their words' },
        summary: { type: 'string', description: 'How it was priced: past invoices used, labor source and confidence, part prices estimated, add-ons and why' },
        sources: { type: 'array', items: { type: 'string' }, description: 'Invoice numbers, websites or data sources used' },
      },
      required: ['orderId'],
    },
  },
  {
    name: 'list_estimates',
    description: 'List estimates in the library, newest first, with their rating and feedback. unratedOnly shows the ones still waiting for a rating.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        unratedOnly: { type: 'boolean' },
        search: { type: 'string', description: 'Words to match in customer, vehicle, request or job names' },
        limit: { type: 'number', description: 'Default 20' },
      },
    },
  },
  {
    name: 'rate_estimate',
    description: 'Rate an estimate in the library 1-5 and record what was right or wrong and what to do differently next time. Identify it by orderId or estimate number.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        orderId: { type: 'string' },
        orderNumber: { type: 'string', description: 'The estimate number shown in Shopmonkey, e.g. 5190' },
        rating: { type: 'number', description: '1 (poor) to 5 (perfect)' },
        feedback: { type: 'string', description: 'What was good or wrong' },
        changes: { type: 'string', description: 'What Claude should do differently next time (becomes a lesson)' },
        ratedBy: { type: 'string' },
      },
      required: ['rating'],
    },
  },
  {
    name: 'get_estimate_feedback',
    description: 'Before building an estimate, read what the shop said about past estimates for similar jobs or vehicles: ratings, feedback and "do differently next time" lessons, plus the most recent general lessons. Apply them.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        job: { type: 'string', description: 'The job in plain words' },
        make: { type: 'string' },
        model: { type: 'string' },
      },
    },
  },
];

export const handlers: ToolHandlerMap = {
  async log_estimate(args) {
    if (!args.orderId) return json({ error: 'orderId is required' }, true);
    const entry = await logEstimate(String(args.orderId), {
      request: typeof args.request === 'string' ? args.request : undefined,
      summary: typeof args.summary === 'string' ? args.summary : undefined,
      sources: Array.isArray(args.sources) ? args.sources.map(String) : undefined,
    });
    return json({ logged: true, entry, storage: storageNote() });
  },

  async list_estimates(args) {
    const lib = await loadLibrary();
    const words = typeof args.search === 'string' ? args.search.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const rows = lib
      .filter((e) => !(args.unratedOnly === true && e.rating !== undefined))
      .filter((e) => {
        if (!words.length) return true;
        const hay = [e.customer, e.vehicle, e.request, e.orderNumber, ...e.services.map((s) => s.name)].join(' ').toLowerCase();
        return words.every((w) => hay.includes(w));
      });
    const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 200);
    const rated = lib.filter((e) => e.rating !== undefined);
    return json({
      total: lib.length,
      rated: rated.length,
      averageRating: rated.length ? Math.round((rated.reduce((n, e) => n + (e.rating ?? 0), 0) / rated.length) * 10) / 10 : undefined,
      showing: Math.min(rows.length, limit),
      estimates: rows.slice(0, limit),
      storage: storageNote(),
    });
  },

  async rate_estimate(args) {
    const rating = Number(args.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return json({ error: 'rating must be a whole number from 1 to 5' }, true);
    if (!args.orderId && args.orderNumber === undefined) return json({ error: 'give orderId or orderNumber' }, true);
    const lib = await loadLibrary();
    let entry = findEntry(lib, args);
    if (!entry && args.orderId) entry = await logEstimate(String(args.orderId));
    if (!entry) return json({ error: `Estimate ${String(args.orderNumber)} is not in the library. Log it first with log_estimate (needs the orderId).` }, true);
    entry.rating = rating;
    if (typeof args.feedback === 'string') entry.feedback = args.feedback;
    if (typeof args.changes === 'string') entry.changes = args.changes;
    if (typeof args.ratedBy === 'string') entry.ratedBy = args.ratedBy;
    entry.ratedAt = new Date().toISOString();
    await save();
    return json({ rated: true, entry, storage: storageNote() });
  },

  async get_estimate_feedback(args) {
    const lib = (await loadLibrary()).filter((e) => e.rating !== undefined || e.feedback || e.changes);
    const jobT = typeof args.job === 'string' ? tokens(args.job) : [];
    const make = typeof args.make === 'string' ? args.make.toLowerCase() : '';
    const model = typeof args.model === 'string' ? args.model.toLowerCase() : '';
    const view = (e: LibraryEntry) => ({
      orderNumber: e.orderNumber, vehicle: e.vehicle, request: e.request,
      jobs: e.services.map((s) => s.name), rating: e.rating, feedback: e.feedback, changes: e.changes, ratedAt: e.ratedAt,
    });
    const similarJob = jobT.length
      ? lib.filter((e) => {
          const t = ' ' + tokens([e.request ?? '', ...e.services.map((s) => s.name)].join(' ')).join(' ') + ' ';
          const hits = jobT.filter((w) => t.includes(` ${w} `)).length;
          return hits / jobT.length >= 0.5;
        })
      : [];
    const sameVehicle = make
      ? lib.filter((e) => (e.vehicle ?? '').toLowerCase().includes(make) && (!model || (e.vehicle ?? '').toLowerCase().includes(model)))
      : [];
    const lessons = lib.filter((e) => e.changes).slice(0, 15);
    return json({
      similarJobs: similarJob.slice(0, 10).map(view),
      sameVehicle: sameVehicle.slice(0, 5).map(view),
      recentLessons: lessons.map((e) => ({ orderNumber: e.orderNumber, rating: e.rating, changes: e.changes })),
      note: lib.length ? undefined : 'No rated estimates yet.',
    });
  },
};
