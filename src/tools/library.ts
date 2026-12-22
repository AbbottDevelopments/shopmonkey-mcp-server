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
  original?: ServiceSnap[];  // the estimate as Claude saved it, kept to compare with what the shop changed
  review?: { checkedAt: string; status?: string; outcome: 'unchanged' | 'changed'; lessons: string[]; final?: boolean };
}

type ServiceSnap = { name: string; recommended?: boolean; laborHours?: number; subtotalDollars?: number };

/** A rule learned from the advisor (said in chat) or from what the shop changed on a saved estimate. */
export interface Lesson { text: string; source: 'advisor' | 'auto'; job?: string; make?: string; model?: string; orderNumber?: string; at: string }

const file = () => path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'estimate-library.json');
const persistent = () => Boolean(process.env.DATA_DIR);

let cache: LibraryEntry[] | undefined;
let lessons: Lesson[] = [];
let writing: Promise<void> = Promise.resolve();

export async function loadLibrary(): Promise<LibraryEntry[]> {
  if (cache) return cache;
  try {
    const raw = JSON.parse(await fs.readFile(file(), 'utf8'));
    cache = Array.isArray(raw?.entries) ? (raw.entries as LibraryEntry[]) : [];
    lessons = Array.isArray(raw?.lessons) ? (raw.lessons as Lesson[]) : [];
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
    await fs.writeFile(tmp, JSON.stringify({ version: 2, entries, lessons }, null, 1));
    await fs.rename(tmp, f);
  });
  return writing;
}

/** Test hook. */
export function _resetLibrary(entries: LibraryEntry[] = [], l: Lesson[] = []): void { cache = entries; lessons = l; }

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
  if (!entry.original) entry.original = entry.services.map((x) => ({ ...x }));
  if (existing) Object.assign(existing, entry); else lib.unshift(entry);
  await save();
  return existing ?? entry;
}

/** Save a lesson; the same text for the same job is not stored twice. Keeps the newest 500. */
export async function addLesson(l: Omit<Lesson, 'at'>): Promise<Lesson> {
  await loadLibrary();
  const text = l.text.trim().slice(0, 600);
  const dup = lessons.find((x) => x.text.toLowerCase() === text.toLowerCase() && (x.job ?? '') === (l.job ?? ''));
  if (dup) return dup;
  const lesson: Lesson = { ...l, text, at: new Date().toISOString() };
  lessons.unshift(lesson);
  lessons = lessons.slice(0, 500);
  await save();
  return lesson;
}

const MAKES = ['acura','alfa romeo','audi','bmw','buick','cadillac','chevrolet','chevy','chrysler','dodge','fiat','ford','genesis','gmc','honda','hyundai','infiniti','jaguar','jeep','kia','land rover','lexus','lincoln','mazda','mercedes-benz','mercedes','mini','mitsubishi','nissan','porsche','ram','subaru','tesla','toyota','volkswagen','vw','volvo'];
export function splitVehicle(v?: string): { make?: string; model?: string } {
  const t = (v ?? '').toLowerCase().replace(/^\d{4}\s+/, '');
  const make = MAKES.find((m) => t.startsWith(m + ' ') || t === m);
  if (!make) return {};
  const model = t.slice(make.length).trim().split(/\s+/)[0];
  return { make, model: model || undefined };
}

/** Compare the estimate as saved with what it looks like now and describe each change the shop made. */
export function diffEstimate(before: ServiceSnap[], after: ServiceSnap[]): string[] {
  const key = (n: string) => n.trim().toLowerCase();
  const now = new Map(after.map((x) => [key(x.name), x]));
  const was = new Map(before.map((x) => [key(x.name), x]));
  const out: string[] = [];
  for (const b of before) {
    const a = now.get(key(b.name));
    if (!a) { out.push(`removed "${b.name}"${b.recommended ? ' (a recommended add-on)' : ''}`); continue; }
    const bh = b.laborHours ?? 0, ah = a.laborHours ?? 0;
    if (Math.abs(ah - bh) >= 0.2) out.push(`changed "${b.name}" labour from ${bh} h to ${ah} h`);
    const bs = b.subtotalDollars ?? 0, as = a.subtotalDollars ?? 0;
    if (Math.abs(as - bs) >= 20 && Math.abs(as - bs) >= 0.1 * Math.max(bs, 1)) out.push(`changed "${b.name}" price from $${bs.toFixed(2)} to $${as.toFixed(2)}`);
  }
  for (const a of after) if (!was.has(key(a.name))) out.push(`added "${a.name}"${a.subtotalDollars ? ` ($${a.subtotalDollars.toFixed(2)})` : ''}`);
  return out;
}

let reviewing = false;
/**
 * Look again at estimates Claude saved in the last 60 days. Whatever the shop changed before sending or
 * invoicing it (labour hours, prices, jobs removed or added) becomes a lesson automatically.
 */
export async function reviewEstimates(now = Date.now()): Promise<{ checked: number; newLessons: number }> {
  if (reviewing) return { checked: 0, newLessons: 0 };
  reviewing = true;
  let checked = 0, newLessons = 0;
  try {
    const lib = await loadLibrary();
    for (const e of lib) {
      if (e.review?.final) continue;
      const age = now - Date.parse(e.createdAt);
      if (!(age > 60 * 60 * 1000)) continue; // give the advisor an hour first
      if (e.review && now - Date.parse(e.review.checkedAt) < 5 * 60 * 60 * 1000) continue;
      const id = sanitizePathParam(e.orderId);
      let order: Row, list: Row[];
      try {
        order = await shopmonkeyRequest<Row>('GET', `/order/${id}`);
        const sv = await shopmonkeyRequest<Row[]>('GET', `/order/${id}/service`);
        list = Array.isArray(sv) ? sv : [];
      } catch { continue; }
      checked++;
      const after: ServiceSnap[] = list.map((sv) => ({
        name: String(sv.name ?? ''), recommended: sv.recommended === true,
        laborHours: (Array.isArray(sv.labors) ? (sv.labors as Row[]) : []).reduce((n, l) => n + (typeof l.hours === 'number' ? l.hours : 0), 0),
        subtotalDollars: (cents(sv.calculatedLaborCents) + cents(sv.calculatedPartsCents) + cents(sv.calculatedFeeCents)) / 100,
      }));
      const before = e.original ?? e.services;
      if (!e.original) e.original = before.map((x) => ({ ...x }));
      const changes = diffEstimate(before, after);
      const status = String(order.status ?? '');
      const done = status === 'Invoice' || order.deleted === true || age > 60 * 24 * 60 * 60 * 1000;
      const known = new Set(e.review?.lessons ?? []);
      const { make, model } = splitVehicle(e.vehicle);
      for (const c of changes) {
        if (known.has(c)) continue;
        known.add(c);
        const job = (/"([^"]+)"/.exec(c) ?? [])[1];
        await addLesson({ text: `Estimate #${e.orderNumber ?? '?'} (${e.vehicle ?? 'vehicle'}): the shop ${c}.`, source: 'auto', job, make, model, orderNumber: e.orderNumber });
        newLessons++;
      }
      e.review = { checkedAt: new Date(now).toISOString(), status, outcome: known.size ? 'changed' : 'unchanged', lessons: [...known], final: done };
      e.services = after;
    }
    if (checked) await save();
  } finally { reviewing = false; }
  return { checked, newLessons };
}

let learnTimer: ReturnType<typeof setInterval> | undefined;
/** Called once at startup: review saved estimates a few minutes after boot, then every 3 hours. */
export function startLearning(): void {
  if (learnTimer || process.env.LEARNING === 'off') return;
  const run = () => void reviewEstimates().then((r) => { if (r.checked) process.stdout.write(`Learning: checked ${r.checked} estimates, ${r.newLessons} new lessons\n`); }).catch(() => {});
  setTimeout(run, 3 * 60 * 1000).unref?.();
  learnTimer = setInterval(run, 3 * 60 * 60 * 1000);
  learnTimer.unref?.();
}

/** After the estimator itself changed a logged estimate, take its current state as the new baseline, so the change isn't learned as a shop edit. */
export async function rebaseline(orderId: string): Promise<boolean> {
  const lib = await loadLibrary();
  const e = lib.find((x) => x.orderId === orderId);
  if (!e) return false;
  try {
    const sv = await shopmonkeyRequest<Row[]>('GET', `/order/${sanitizePathParam(orderId)}/service`);
    e.services = (Array.isArray(sv) ? sv : []).map((x) => ({
      name: String(x.name ?? ''), recommended: x.recommended === true,
      laborHours: (Array.isArray(x.labors) ? (x.labors as Row[]) : []).reduce((n, l) => n + (typeof l.hours === 'number' ? l.hours : 0), 0),
      subtotalDollars: (cents(x.calculatedLaborCents) + cents(x.calculatedPartsCents) + cents(x.calculatedFeeCents)) / 100,
    }));
    e.original = e.services.map((x) => ({ ...x }));
    e.updatedAt = new Date().toISOString();
    await save();
    return true;
  } catch { return false; }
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
    name: 'save_lesson',
    description: 'Remember a rule for future estimates, e.g. when the advisor corrects a price, an hour, a part or the way something is written. Say it as an instruction ("Quote BMW alignments at $220, not $180").',
    inputSchema: {
      type: 'object' as const,
      properties: {
        text: { type: 'string', description: 'The rule, as an instruction for next time' },
        job: { type: 'string', description: 'The job it applies to, if any' },
        make: { type: 'string' }, model: { type: 'string' },
      },
      required: ['text'],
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

  async save_lesson(args) {
    if (typeof args.text !== 'string' || !args.text.trim()) return json({ error: 'text is required' }, true);
    const lesson = await addLesson({
      text: args.text, source: 'advisor',
      job: typeof args.job === 'string' ? args.job : undefined,
      make: typeof args.make === 'string' ? args.make.toLowerCase() : undefined,
      model: typeof args.model === 'string' ? args.model.toLowerCase() : undefined,
    });
    return json({ saved: true, lesson, storage: storageNote() });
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
      learned: matchLessons(jobT, make, model),
      note: lib.length || all().length ? 'learned: rules from the advisor and from what the shop changed on saved estimates. Advisor rules win; follow a shop change when the same thing was changed more than once.' : 'No feedback yet.',
    });
  },
};

function all(): Lesson[] { return lessons; }
/** Lessons that fit this job and vehicle (advisor rules first), plus the newest general advisor rules. */
function matchLessons(jobT: string[], make: string, model: string): Array<Pick<Lesson, 'text' | 'source'>> {
  const fits = (l: Lesson) => {
    const jobOk = !l.job || (jobT.length > 0 && tokens(l.job).some((w) => jobT.includes(w)));
    const alias = (m: string) => ({ vw: 'volkswagen', chevy: 'chevrolet', mercedes: 'mercedes-benz' } as Record<string, string>)[m] ?? m;
    const vehOk = !l.make || !make || alias(l.make) === alias(make);
    const modelOk = !l.model || !model || model.includes(l.model) || l.model.includes(model);
    return jobOk && vehOk && modelOk && (Boolean(l.job) || l.source === 'advisor');
  };
  const hits = lessons.filter((l) => (l.job || l.make) && fits(l)); // specific rules first, then general ones
  const ranked = [...hits.filter((l) => l.source === 'advisor'), ...hits.filter((l) => l.source === 'auto')];
  const general = lessons.filter((l) => l.source === 'advisor' && !l.job && !l.make).slice(0, 10);
  const seen = new Set<string>();
  return [...ranked, ...general].filter((l) => (seen.has(l.text) ? false : (seen.add(l.text), true))).slice(0, 20).map((l) => ({ text: l.text, source: l.source }));
}
