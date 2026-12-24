// Interactive repair guides for the tech tool. Written by Claude for the exact vehicle and job, using the
// shop's own data (VIN decode, Open Labor Project times and fluid specs, the shop's past invoices) for the
// facts it has. It is NOT the factory procedure: every spec is marked to verify in OEM service information.
// Guides are kept on the volume, so the second tech to open the same job on the same vehicle gets it instantly.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { runTool } from '../registry.js';
import { decodeVin } from '../tools/vin.js';
import { fail, type Row } from './shop.js';

const file = () => path.join(process.env.DATA_DIR || './data', 'guides.json');
let cache: Record<string, Row> | undefined;
const pending = new Map<string, Promise<Row>>();
async function load(): Promise<Record<string, Row>> {
  if (cache) return cache;
  try { cache = JSON.parse(await fs.readFile(file(), 'utf8')) as Record<string, Row>; } catch { cache = {}; }
  return cache;
}
async function store(): Promise<void> {
  const f = file();
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(`${f}.tmp`, JSON.stringify(cache ?? {}));
  await fs.rename(`${f}.tmp`, f);
}
export function _resetGuides(): void { cache = {}; pending.clear(); }

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const GUIDE_VERSION = 'v2'; // bump when the guide style changes, so saved guides are rewritten
export function guideKey(vehicle: string, engine: string, job: string): string { return [GUIDE_VERSION, norm(vehicle), norm(engine), norm(job)].join('|'); }

export function parseGuide(text: string): Row {
  let g: Row;
  try { g = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Row; } catch { throw fail(502, 'The guide came back unreadable. Try again.'); }
  const list = (x: unknown, n: number) => (Array.isArray(x) ? x : []).map((v) => (typeof v === 'string' ? v.trim() : v)).filter(Boolean).slice(0, n);
  const sections = (Array.isArray(g.sections) ? (g.sections as Row[]) : []).slice(0, 12).map((s) => ({
    title: String(s.title ?? '').slice(0, 120),
    steps: (Array.isArray(s.steps) ? (s.steps as Row[]) : []).slice(0, 30).map((st) => ({
      text: String(typeof st === 'string' ? st : st.text ?? '').slice(0, 600),
      caution: typeof st === 'object' && st.caution ? String(st.caution).slice(0, 300) : undefined,
      tip: typeof st === 'object' && st.tip ? String(st.tip).slice(0, 300) : undefined,
      spec: typeof st === 'object' && st.spec ? String(st.spec).slice(0, 160) : undefined,
    })).filter((st) => st.text),
  })).filter((s) => s.steps.length);
  if (!sections.length) throw fail(502, 'The guide came back empty. Try again.');
  return {
    title: String(g.title ?? '').slice(0, 160), summary: String(g.summary ?? '').slice(0, 500),
    confirmFirst: list(g.confirmFirst, 8), tools: list(g.tools, 20), parts: list(g.parts, 20), safety: list(g.safety, 8),
    sections, specs: (Array.isArray(g.specs) ? (g.specs as Row[]) : []).slice(0, 25).map((x) => ({ item: String(x.item ?? '').slice(0, 120), value: String(x.value ?? '').slice(0, 120), source: String(x.source ?? 'estimate').slice(0, 60) })),
    finalChecks: list(g.finalChecks, 12),
  };
}

async function facts(vehicle: string, vin: string, job: string): Promise<Row> {
  const out: Row = {};
  let year: number | undefined, make: string | undefined, model: string | undefined, engine: string | undefined;
  if (vin) {
    try { const d = await decodeVin(vin); if (d.valid) { out.vinDecode = d; year = d.year as number; make = d.make as string; model = d.model as string; engine = d.engine as string; } } catch { /* ok */ }
  }
  if (!year) { const m = /^(\d{4})\s+(\S+)\s+(\S+)/.exec(vehicle); if (m) { year = Number(m[1]); make = m[2]; model = m[3]; } }
  if (year && make && model) {
    const veh = { year, make, model, engine, vin: vin || undefined };
    const safe = async (p: Promise<unknown>) => { try { return await Promise.race([p, new Promise((r) => setTimeout(() => r(undefined), 12_000))]); } catch { return undefined; } };
    const [labor, fluids, past] = await Promise.all([
      safe(runTool('lookup_labor_times', { ...veh, job })),
      /oil|fluid|coolant|flush|trans|diff|brake|power steering|atf|filter|pan|pump|radiator|hose|axle|seal|caliper|line|cooler|gasket/i.test(job) ? safe(runTool('lookup_fluid_specs', veh)) : undefined,
      safe(runTool('find_past_jobs', { query: job, year, make, model, limit: 2 })),
    ]);
    out.laborGuide = labor; out.fluidSpecs = fluids; out.pastJobs = past;
  }
  return out;
}

const PROMPT = `You write repair guides for professional technicians at an independent shop in BC, Canada. They are experienced: keep it short.
Write the guide for EXACTLY this vehicle and job, from your own knowledge plus the shop data given.
Style:
- Point form only. Each step is ONE short line (max ~12 words), starting with a verb: "Remove 4 x 12 mm pan bolts". No explanations, no filler.
- Put fastener sizes in the step where they're used.
- caution/tip only when it really matters, max ~10 words.
- summary: one short line.
Tools: ONLY special tools and the socket/wrench/bit sizes needed (e.g. "10, 12, 14 mm sockets", "T45 Torx", "seal cutter", "spring compressor"). Never list obvious things (hoist, jack, stands, drain pan, ratchet, gloves, rags, scraper).
Parts: parts and fluids needed, with fluid type AND capacity when the job involves a fluid (take capacities from the shop data's fluid specs when given).
Safety: only real job-specific hazards (high voltage, airbag, spring tension, hot exhaust). Usually none.
Specs: torque values, fluid capacities and types. Never present one as certain unless it comes from the shop data; otherwise source "estimate - verify in OEM".
If the variant matters (engine, 2WD/4WD, upper vs lower pan), say which you assumed in confirmFirst (short).
No part numbers unless they are in the shop data.
Reply with JSON only:
{"title":"...","summary":"one line","confirmFirst":["..."],"tools":["..."],"parts":["..."],"safety":[],
 "sections":[{"title":"Remove","steps":[{"text":"...","caution":"optional","spec":"optional e.g. 7 N·m"}]}],
 "specs":[{"item":"Pan bolts","value":"~7 N·m","source":"estimate - verify in OEM"}],
 "finalChecks":["..."]}`;

/** The guide for this vehicle and job: from the cache, or written now. */
export async function guideFor(input: { vehicle: string; vin: string; job: string; note?: string; fresh?: boolean }): Promise<Row> {
  if (!process.env.ANTHROPIC_API_KEY) throw fail(503, 'Guides are not set up yet (ANTHROPIC_API_KEY on Railway).');
  const job = input.job.trim().slice(0, 200);
  if (!job) throw fail(400, 'Which job?');
  const all = await load();
  let engine = '';
  if (input.vin) { try { const d = await decodeVin(input.vin); if (d.valid) engine = String(d.engine ?? ''); } catch { /* ok */ } }
  const key = guideKey(input.vehicle, engine, job);
  if (!input.fresh && all[key]) return { ...all[key], key, cached: true };
  const running = pending.get(key);
  if (running) return running;
  const p = (async () => {
    const base = await facts(input.vehicle, input.vin, job);
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': String(process.env.ANTHROPIC_API_KEY), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6', max_tokens: 6000, system: PROMPT,
        messages: [{ role: 'user', content: `Vehicle: ${input.vehicle}${engine ? ` (${engine})` : ''}${input.vin ? `, VIN ${input.vin}` : ''}\nJob: ${job}${input.note ? `\nAdvisor's note on the job: ${input.note.slice(0, 500)}` : ''}\n\nShop data (JSON):\n${JSON.stringify(base).slice(0, 12_000)}` }],
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Row;
    if (!res.ok) throw fail(res.status === 429 || res.status === 529 ? 503 : 502, res.status === 429 || res.status === 529 ? 'Claude is busy. Try again in a minute.' : `Guide failed: ${String(((data.error ?? {}) as Row).message ?? res.status)}`);
    const g = parseGuide(((data.content ?? []) as Row[]).filter((b) => b.type === 'text').map((b) => String(b.text)).join(''));
    const lg = base.laborGuide as Row | undefined;
    const t = Array.isArray(lg?.laborTimes) ? ((lg!.laborTimes as Row[])[0]) : undefined;
    const out = { ...g, key, vehicle: input.vehicle, engine: engine || undefined, job, bookHours: t?.hours, madeAt: new Date().toISOString() };
    all[key] = out;
    await store();
    return out;
  })();
  pending.set(key, p);
  try { return await p; } finally { pending.delete(key); }
}
