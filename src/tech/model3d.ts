// 3D walkthroughs: a simple, clean 3D scene of the parts involved in a guide, with one scene state per
// guide step (parts move, come off, light up). Made by Claude only when a tech asks for it, then kept on
// the volume so each vehicle-and-job is only modelled once.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fail, type Row } from './shop.js';

const file = () => path.join(process.env.DATA_DIR || './data', 'models3d.json');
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
export function _resetModels(): void { cache = {}; pending.clear(); }

const SHAPES = new Set(['box', 'cylinder', 'sphere', 'torus', 'cone', 'capsule']);
const num = (x: unknown, lo: number, hi: number, d = 0) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const vec = (x: unknown, lo: number, hi: number, d = 0): [number, number, number] => { const a = Array.isArray(x) ? x : []; return [num(a[0], lo, hi, d), num(a[1], lo, hi, d), num(a[2], lo, hi, d)]; };
const color = (x: unknown) => (typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x) ? x : '#9aa0a8');

/** Keep only what the viewer understands, with sane sizes and positions. */
export function cleanModel(raw: Row, stepCount: number): Row {
  const parts = (Array.isArray(raw.parts) ? (raw.parts as Row[]) : []).slice(0, 40).map((p, i) => ({
    id: String(p.id ?? `p${i}`).replace(/[^\w-]/g, '').slice(0, 40) || `p${i}`,
    name: String(p.name ?? '').slice(0, 60),
    shape: SHAPES.has(String(p.shape)) ? String(p.shape) : 'box',
    size: vec(p.size, 0.01, 3, 0.2), position: vec(p.position, -3, 3), rotation: vec(p.rotation, -7, 7),
    color: color(p.color), metal: p.metal === true, opacity: num(p.opacity, 0.15, 1, 1),
  }));
  const ids = new Set(parts.map((p) => p.id));
  const steps = (Array.isArray(raw.steps) ? (raw.steps as Row[]) : []).slice(0, Math.max(stepCount, 1) + 2).map((s) => ({
    text: String(s.text ?? '').slice(0, 300),
    focus: (Array.isArray(s.focus) ? s.focus : []).map(String).filter((x) => ids.has(x)).slice(0, 8),
    actions: (Array.isArray(s.actions) ? (s.actions as Row[]) : []).slice(0, 20).filter((a) => ids.has(String(a.part))).map((a) => ({
      part: String(a.part),
      ...(a.move ? { move: vec(a.move, -3, 3) } : {}),
      ...(a.rotate ? { rotate: vec(a.rotate, -7, 7) } : {}),
      ...(a.hide === true ? { hide: true } : {}),
      ...(a.show === true ? { show: true } : {}),
    })),
    arrow: Array.isArray(s.arrow) && s.arrow.length === 2 ? [vec((s.arrow as unknown[])[0], -3, 3), vec((s.arrow as unknown[])[1], -3, 3)] : undefined,
  })).filter((s) => s.text);
  if (parts.length < 2 || steps.length < 1) throw fail(502, 'The 3D model came back incomplete. Try again.');
  return { parts, steps, camera: vec(raw.camera, -8, 8, 2.5), title: String(raw.title ?? '').slice(0, 120) };
}

const PROMPT = `You build simple, clear 3D walkthroughs for car repairs, shown to technicians on a phone.
Make a schematic scene (not photo-real, not to exact scale) of only the parts that matter for this job, made of basic shapes: box, cylinder, sphere, torus, cone, capsule.
Coordinates in metres, the whole scene inside -1.5..1.5 on each axis, Y is up, the ground is y = 0 under the vehicle. Keep it tidy: 6-25 parts, recognisable proportions, good-looking colours (body/engine block greys, the part being serviced in a clear accent colour, fasteners small dark cylinders; group repeated bolts sensibly instead of modelling dozens).
Make one step for each guide step, in order, with the same meaning. Each step says which parts to look at (focus) and what changes: move (absolute new position), rotate (absolute radians), hide (removed), show. Changes carry forward to later steps. Optional arrow [from, to] to show a direction (e.g. where a bolt comes out).
Reply with JSON only:
{"title":"...","camera":[x,y,z],"parts":[{"id":"pan","name":"Lower oil pan","shape":"box","size":[0.6,0.12,0.45],"position":[0,0.35,0],"rotation":[0,0,0],"color":"#c9a227","metal":true}],
 "steps":[{"text":"short step text","focus":["pan"],"actions":[{"part":"skid","hide":true}],"arrow":[[0,0.3,0],[0,0.1,0]]}]}`;

/** The 3D walkthrough for a guide: from the store, or built now (once). */
export async function modelFor(key: string, guide: Row): Promise<Row> {
  if (!process.env.ANTHROPIC_API_KEY) throw fail(503, '3D models are not set up yet (ANTHROPIC_API_KEY on Railway).');
  const all = await load();
  if (all[key]) return { ...all[key], cached: true };
  const running = pending.get(key);
  if (running) return running;
  const steps = ((guide.sections ?? []) as Row[]).flatMap((s) => ((s.steps ?? []) as Row[]).map((x) => String(x.text)));
  const p = (async () => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': String(process.env.ANTHROPIC_API_KEY), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6', max_tokens: 8000, system: PROMPT,
        messages: [{ role: 'user', content: `Vehicle: ${String(guide.vehicle ?? '')}${guide.engine ? ` (${String(guide.engine)})` : ''}\nJob: ${String(guide.title || guide.job)}\nGuide steps (${steps.length}):\n${steps.map((t, i) => `${i + 1}. ${t}`).join('\n')}` }],
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Row;
    if (!res.ok) throw fail(res.status === 429 || res.status === 529 ? 503 : 502, res.status === 429 || res.status === 529 ? 'Claude is busy. Try again in a minute.' : `3D model failed: ${String(((data.error ?? {}) as Row).message ?? res.status)}`);
    const text = ((data.content ?? []) as Row[]).filter((b) => b.type === 'text').map((b) => String(b.text)).join('');
    let raw: Row;
    try { raw = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Row; } catch { throw fail(502, 'The 3D model came back unreadable. Try again.'); }
    const out = { ...cleanModel(raw, steps.length), madeAt: new Date().toISOString() };
    all[key] = out;
    await store();
    return out;
  })();
  pending.set(key, p);
  try { return await p; } finally { pending.delete(key); }
}
