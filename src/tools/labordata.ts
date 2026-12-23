// Outside repair data from the Open Labor Project API (openlaborproject.com):
// labor times, fluid specs and maintenance schedules by year/make/model.
//
// Shopmonkey's built-in MOTOR guide is not reachable through its API, so this is
// the labor-time source when the shop's own past invoices have no history.
// Set OLP_API_KEY to enable. Values carry a confidence level (estimated, medium,
// high, oem_verified); the data comes from industry guides and technician
// submissions, so it is a reference, not OEM data.
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolHandlerMap } from '../types/tools.js';
import { promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';

type Row = Record<string, unknown>;

const BASE = 'https://openlaborproject.com/api/v1';
const TIMEOUT_MS = 20_000;

export function slug(s: unknown): string {
  return String(s ?? '').toLowerCase().trim().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function notConfigured() {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        configured: false,
        note: 'Open Labor Project is not set up (no OLP_API_KEY on the server). Use find_past_jobs and web research instead.',
      }, null, 2),
    }],
  };
}

// Every lookup counts against the daily quota, so identical lookups share one request: answers are kept
// for 6 hours, and a lookup already on its way is reused rather than sent again.
const CACHE_MS = 6 * 60 * 60 * 1000;
const answers = new Map<string, { at: number; value: Promise<{ ok: boolean; status: number; body: Row }> }>();
export function _clearOlpCache(): void { answers.clear(); jobSlugs.clear(); }

export async function olpGet(apiPath: string, params: Record<string, string | undefined>): Promise<{ ok: boolean; status: number; body: Row }> {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== '').sort(([a], [b]) => a.localeCompare(b)));
  const key = `${apiPath}?${new URLSearchParams(clean as Record<string, string>).toString()}`;
  const hit = answers.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = olpFetch(apiPath, clean as Record<string, string>);
  answers.set(key, { at: Date.now(), value });
  // Don't keep failures (timeouts, 5xx) so the next lookup tries again.
  value.then((r) => { if (!r.ok && r.status !== 404) answers.delete(key); }, () => answers.delete(key));
  if (answers.size > 2000) answers.delete(answers.keys().next().value as string);
  return value;
}

async function olpFetch(apiPath: string, params: Record<string, string>): Promise<{ ok: boolean; status: number; body: Row }> {
  const path = apiPath;
  const key = process.env.OLP_API_KEY;
  if (!key) throw new Error('OLP_API_KEY is not set');
  const url = new URL(`${BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { 'x-api-key': key, accept: 'application/json' }, signal: ctrl.signal });
    let body: Row = {};
    try { body = (await res.json()) as Row; } catch { /* non-JSON error page */ }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(t);
  }
}

function vehicleParams(args: Row) {
  if (!args.year || !args.make || !args.model) throw new Error('year, make and model are required');
  const vin = typeof args.vin === 'string' && /^[A-HJ-NPR-Z0-9]{17}$/i.test(args.vin.trim()) ? args.vin.trim().toUpperCase() : undefined;
  return {
    year: String(Number(args.year)),
    make: slug(args.make),
    model: slug(args.model),
    // A VIN settles the engine and drivetrain in one step, so the answer is one flat list.
    vin,
    engine: args.engine && !vin ? slug(args.engine) : undefined,
    region: typeof args.region === 'string' ? args.region.toUpperCase() : 'US',
  };
}

// Job slugs never change, so once a job is matched exactly its slug is kept (on the volume) and sent next time.
const jobSlugs = new Map<string, string>();
const slugFile = () => (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'olp-job-slugs.json') : '');
let slugsLoaded = false;
function loadSlugs(): void {
  if (slugsLoaded) return;
  slugsLoaded = true;
  try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(slugFile(), 'utf8')) as Record<string, string>)) jobSlugs.set(k, v); } catch { /* none yet */ }
}
function saveSlugs(): void {
  const f = slugFile();
  if (!f) return;
  void fsp.mkdir(path.dirname(f), { recursive: true }).then(() => fsp.writeFile(f, JSON.stringify(Object.fromEntries(jobSlugs)))).catch(() => {});
}
export function jobKey(job: unknown): string { return slug(job); }

/** How the job words matched: 'exact' when every word matched, 'partial' when the reply only lists the closest jobs. */
export function jobMatchOf(body: Row): { status: string; closest: Row[] } {
  const meta = (body.meta ?? {}) as Row;
  const jm = meta.jobMatch as unknown;
  if (jm === undefined || jm === null) return { status: 'unknown', closest: [] };
  if (typeof jm === 'string') return { status: jm.toLowerCase(), closest: [] };
  const o = jm as Row;
  const status = String(o.status ?? o.type ?? o.match ?? o.result ?? 'unknown').toLowerCase();
  const list = [o.closest, o.closestJobs, o.candidates, o.suggestions, o.jobs].find(Array.isArray) as unknown[] | undefined;
  const closest = (list ?? []).map((x) => (typeof x === 'string' ? { job: x } : (x as Row)));
  return { status, closest };
}

function errorResult(status: number, body: Row) {
  const e = (body.error ?? {}) as Row;
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ found: false, status, code: e.code ?? null, message: e.message ?? `Open Labor Project returned HTTP ${status}`, meta: body.meta ?? null }, null, 2),
    }],
    ...(status === 404 ? {} : { isError: true }),
  };
}

/** Flatten labor rows from { data: { engines: [{ engine, laborTimes: [...] }] } } or { data: [...] }. */
export function flattenLabor(body: Row): Row[] {
  const data = body.data as Row | Row[] | undefined;
  if (Array.isArray(data)) return data;
  if (!data) return [];
  const out: Row[] = [];
  if (Array.isArray(data.engines)) {
    for (const e of data.engines as Row[]) {
      for (const lt of (Array.isArray(e.laborTimes) ? e.laborTimes : []) as Row[]) out.push({ engine: e.engine, ...lt });
    }
  }
  if (Array.isArray(data.laborTimes)) out.push(...(data.laborTimes as Row[]));
  return out;
}

function matchesJob(row: Row, words: string[]): boolean {
  if (!words.length) return true;
  const hay = `${String(row.job ?? '')} ${String(row.jobSlug ?? '')} ${String(row.category ?? '')}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

export const definitions: Tool[] = [
  {
    name: 'lookup_labor_times',
    description:
      'Labor-guide times from Open Labor Project for a year/make/model (optionally engine) and job. Returns hours with a low-high range and a confidence level (estimated / medium / high / oem_verified). ' +
      'Use when find_past_jobs has no usable history. If jobMatch is partial, the rows are only candidates: pick one by its jobSlug or treat it as no time. Pass the hours to labor lines as bookHours so the shop labor rule is applied. Not OEM data: say so and give the confidence in the plan.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        year: { type: 'number' },
        make: { type: 'string' },
        model: { type: 'string' },
        engine: { type: 'string', description: 'e.g. 2.5L I4 (optional, narrows results)' },
        vin: { type: 'string', description: 'Send it when known: settles engine and drivetrain, one flat list' },
        job: { type: 'string', description: 'Plain words, e.g. "front brake pads", "timing belt". Omit to list all jobs for the vehicle.' },
        jobSlug: { type: 'string', description: 'Exact job id from an earlier result (e.g. vvt-solenoid, cv-axle-front); returns exactly that job' },
        region: { type: 'string', description: 'US (default) or CA' },
      },
      required: ['year', 'make', 'model'],
    },
  },
  {
    name: 'lookup_fluid_specs',
    description: 'Fluid types and capacities (engine oil, transmission, coolant, etc.) from Open Labor Project for a year/make/model. Each value has a confidence level; most are "estimated", so confirm oil spec and capacity against a second source when confidence is not high.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        year: { type: 'number' },
        make: { type: 'string' },
        model: { type: 'string' },
        engine: { type: 'string' },
        vin: { type: 'string' },
        region: { type: 'string' },
      },
      required: ['year', 'make', 'model'],
    },
  },
  {
    name: 'lookup_maintenance_schedule',
    description: 'Factory maintenance schedule from Open Labor Project. With mileage (in miles) it marks each item overdue / due / upcoming — useful for recommending add-on services. Convert km to miles (km x 0.621).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        year: { type: 'number' },
        make: { type: 'string' },
        model: { type: 'string' },
        engine: { type: 'string' },
        mileage: { type: 'number', description: 'Current odometer in MILES' },
        severity: { type: 'string', enum: ['normal', 'severe'], description: 'Severe for short trips, towing, cold climate (default normal)' },
      },
      required: ['year', 'make', 'model'],
    },
  },
];

export const handlers: ToolHandlerMap = {
  async lookup_labor_times(args) {
    if (!process.env.OLP_API_KEY) return notConfigured();
    let p;
    try { p = vehicleParams(args); } catch (e) { return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true }; }
    loadSlugs();
    const asked = typeof args.job === 'string' ? args.job : undefined;
    const known = asked ? jobSlugs.get(jobKey(asked)) : undefined;
    const sentSlug = typeof args.jobSlug === 'string' && args.jobSlug ? slug(args.jobSlug) : known;
    const r = await olpGet('labor-times', { ...p, job: sentSlug ?? (asked ? slug(asked) : undefined) });
    const rows = r.ok ? flattenLabor(r.body) : [];
    if (!r.ok && rows.length === 0) return errorResult(r.status, r.body);
    const data = (r.body.data ?? {}) as Row;
    const byEngine = Array.isArray(data.engines) && (data.engines as Row[]).length > 1;
    const m = jobMatchOf(r.body);
    // Only an exact match (or a slug we sent) is a usable time; a partial match lists candidates to choose from.
    const exact = Boolean(sentSlug) || m.status === 'exact' || m.status === 'full' || m.status === 'all';
    const partial = !exact && Boolean(asked) && m.status !== 'unknown';
    if (exact && asked && !args.jobSlug) {
      const slugs = [...new Set(rows.map((x) => x.jobSlug).filter((x): x is string => typeof x === 'string'))];
      if (slugs.length === 1 && jobSlugs.get(jobKey(asked)) !== slugs[0]) { jobSlugs.set(jobKey(asked), slugs[0]); saveSlugs(); }
    }
    const show = (row: Row) => ({ job: row.job, jobSlug: row.jobSlug, category: row.category, engine: row.engine, hours: row.hours, lowRange: row.lowRange, highRange: row.highRange, confidence: row.confidence });
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          source: 'Open Labor Project (industry guides + technician submissions; not OEM)',
          vehicle: { year: p.year, make: p.make, model: p.model, engine: p.engine, vin: p.vin ? 'sent' : undefined },
          served: r.body.meta ?? null,
          jobMatch: asked ? (exact ? 'exact' : partial ? 'partial' : m.status) : undefined,
          found: rows.length,
          ...(partial
            ? {
                usable: false,
                closestJobs: [...m.closest, ...rows].slice(0, 6).map(show),
                note: `No exact match for "${asked}". These are only the closest jobs, best first, and the first is not always the right one. If one is the same job, call again with its jobSlug; otherwise treat this as no labour-guide time.`,
              }
            : { usable: rows.length > 0, laborTimes: rows.slice(0, 40).map(show) }),
          engines: byEngine ? 'Grouped by engine: send the VIN (or engine) to get one list.' : undefined,
          note2: !partial && rows.length > 40 ? `${rows.length - 40} more not shown — narrow with job, engine or VIN.` : undefined,
        }, null, 2),
      }],
    };
  },

  async lookup_fluid_specs(args) {
    if (!process.env.OLP_API_KEY) return notConfigured();
    let p;
    try { p = vehicleParams(args); } catch (e) { return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true }; }
    const r = await olpGet('fluid-specs', p);
    if (!r.ok) return errorResult(r.status, r.body);
    return { content: [{ type: 'text', text: JSON.stringify({ source: 'Open Labor Project', data: r.body.data, meta: r.body.meta ?? null }, null, 2) }] };
  },

  async lookup_maintenance_schedule(args) {
    if (!process.env.OLP_API_KEY) return notConfigured();
    let p;
    try { p = vehicleParams(args); } catch (e) { return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true }; }
    const r = await olpGet('maintenance-schedule', {
      ...p,
      mileage: args.mileage !== undefined ? String(Math.round(Number(args.mileage))) : undefined,
      severity: typeof args.severity === 'string' ? args.severity : undefined,
    });
    if (!r.ok) return errorResult(r.status, r.body);
    const data = (r.body.data ?? {}) as Row;
    const schedules = Array.isArray(data.schedules) ? (data.schedules as Row[]) : [];
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          source: 'Open Labor Project',
          schedules: schedules.map((s) => ({
            vehicle: s.vehicle, severity: s.severity, confidence: s.confidence,
            dueNow: s.dueNow,
            items: Array.isArray(s.items) ? (s.items as Row[]).filter((i) => !args.mileage || i.status !== 'upcoming' || Number(i.milesUntilDue ?? Infinity) <= 5000) : s.items,
          })),
          meta: r.body.meta ?? null,
        }, null, 2),
      }],
    };
  },
};
