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

export async function olpGet(path: string, params: Record<string, string | undefined>): Promise<{ ok: boolean; status: number; body: Row }> {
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
  return {
    year: String(Number(args.year)),
    make: slug(args.make),
    model: slug(args.model),
    engine: args.engine ? slug(args.engine) : undefined,
    region: typeof args.region === 'string' ? args.region.toUpperCase() : 'US',
  };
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
      'Use when find_past_jobs has no usable history. Pass the hours to labor lines as bookHours so the shop labor rule is applied. Not OEM data: say so and give the confidence in the plan.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        year: { type: 'number' },
        make: { type: 'string' },
        model: { type: 'string' },
        engine: { type: 'string', description: 'e.g. 2.5L I4 (optional, narrows results)' },
        job: { type: 'string', description: 'Plain words, e.g. "front brake pads", "timing belt". Omit to list all jobs for the vehicle.' },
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
    const jobWords = args.job ? slug(args.job).split('-').filter((w) => w.length > 2) : [];
    // Ask with the job first; if that finds nothing, fetch the whole list and filter here.
    let r = await olpGet('labor-times', { ...p, job: args.job ? slug(args.job) : undefined });
    let rows = r.ok ? flattenLabor(r.body) : [];
    if ((r.ok && rows.length === 0) || (!r.ok && r.status === 404 && args.job)) {
      r = await olpGet('labor-times', p);
      rows = r.ok ? flattenLabor(r.body).filter((row) => matchesJob(row, jobWords)) : [];
    }
    if (!r.ok && rows.length === 0) return errorResult(r.status, r.body);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          source: 'Open Labor Project (industry guides + technician submissions; not OEM)',
          vehicle: { year: p.year, make: p.make, model: p.model, engine: p.engine },
          served: r.body.meta ?? null,
          found: rows.length,
          laborTimes: rows.slice(0, 40).map((row) => ({
            job: row.job, category: row.category, engine: row.engine, hours: row.hours, lowRange: row.lowRange, highRange: row.highRange, confidence: row.confidence,
          })),
          note: rows.length > 40 ? `${rows.length - 40} more not shown — narrow with job or engine.` : undefined,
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
