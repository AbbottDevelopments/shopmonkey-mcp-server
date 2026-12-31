// 3D walkthroughs: a simple, clean 3D scene of the parts involved in a guide, with one scene state per
// guide step (parts move, come off, light up). Made by Claude only when a tech asks for it, then kept on
// the volume so each vehicle-and-job is only modelled once.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scrubSpecs } from './guide.js';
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

export const LIB_KINDS = ['cv_axle', 'brake_rotor', 'brake_drum', 'caliper', 'caliper_bracket', 'brake_pad', 'wheel_tire', 'hub_knuckle', 'control_arm', 'tie_rod_end', 'strut', 'bolt', 'stud', 'nut', 'lug_nut', 'washer', 'cotter_pin', 'oil_filter', 'drain_plug', 'oil_pan', 'spark_plug', 'ignition_coil', 'pulley'];
const LIB_PARAMS = ['length', 'd', 'width', 'height', 'thickness', 'shaft', 'rim', 'studs', 'coils', 'ribs', 'pistons'];
// Real design differences between cars: the model must pick the one the guide confirmed for this car.
export const LIB_VARIANTS: Record<string, string[]> = { control_arm: ['a_arm', 'l_arm', 'link', 'link_bj'], caliper: ['floating', 'fixed'], lug_nut: ['nut', 'bolt'], strut: ['strut', 'shock'], oil_filter: ['spin_on', 'cartridge'] };
const SHAPES = new Set(['lib', 'box', 'roundbox', 'cylinder', 'hex', 'sphere', 'torus', 'cone', 'capsule', 'extrude', 'lathe', 'tube']);
// CAD-style material palette: a part can name its material instead of a colour.
const MATERIALS: Record<string, { color: string; metal: boolean; roughness: number }> = {
  aluminum: { color: '#c3c8cf', metal: true, roughness: 0.4 }, 'cast aluminum': { color: '#b4b9bf', metal: true, roughness: 0.6 },
  steel: { color: '#9aa1a9', metal: true, roughness: 0.35 }, 'cast iron': { color: '#5f646b', metal: true, roughness: 0.75 },
  'black steel': { color: '#3b3f45', metal: true, roughness: 0.5 }, rubber: { color: '#26282b', metal: false, roughness: 0.9 },
  plastic: { color: '#34373c', metal: false, roughness: 0.65 }, gasket: { color: '#b0643a', metal: false, roughness: 0.8 }, painted: { color: '#2f5d8c', metal: false, roughness: 0.45 },
};
const pts2 = (x: unknown, n: number) => (Array.isArray(x) ? x : []).slice(0, n).map((p) => { const a = Array.isArray(p) ? p : []; return [num(a[0], -3, 3), num(a[1], -3, 3)] as [number, number]; });
const pts3 = (x: unknown, n: number) => (Array.isArray(x) ? x : []).slice(0, n).map((p) => vec(p, -3, 3));
const num = (x: unknown, lo: number, hi: number, d = 0) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const vec = (x: unknown, lo: number, hi: number, d = 0): [number, number, number] => { const a = Array.isArray(x) ? x : []; return [num(a[0], lo, hi, d), num(a[1], lo, hi, d), num(a[2], lo, hi, d)]; };
const color = (x: unknown) => (typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x) ? x : '#9aa0a8');

function matOf(p: Row): { color: string; metal: boolean; roughness: number; material?: string } {
  const m = MATERIALS[String(p.material ?? '').toLowerCase()];
  if (m) return { color: typeof p.color === 'string' && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : m.color, metal: m.metal, roughness: m.roughness, material: String(p.material).toLowerCase() };
  return { color: color(p.color), metal: p.metal === true, roughness: num(p.roughness, 0, 1, p.metal === true ? 0.35 : 0.7) };
}

/** Keep only what the viewer understands, with sane sizes and positions. */
export function cleanModel(raw: Row, stepCount: number): Row {
  const seen = new Set<string>();
  const parts = (Array.isArray(raw.parts) ? (raw.parts as Row[]) : []).slice(0, 90).map((p, i) => {
    const id = String(p.id ?? `p${i}`).replace(/[^\w-]/g, '').slice(0, 40) || `p${i}`;
    let shape = SHAPES.has(String(p.shape)) ? String(p.shape) : 'box';
    const kind = String(p.kind ?? '');
    if (shape === 'lib' && !LIB_KINDS.includes(kind)) shape = 'box';
    const params = shape === 'lib' && p.params && typeof p.params === 'object'
      ? { ...Object.fromEntries(Object.entries(p.params as Row).filter(([k]) => LIB_PARAMS.includes(k)).map(([k, v]) => [k, num(v, 0, ['studs', 'coils', 'ribs', 'pistons'].includes(k) ? 12 : 3)]).filter(([, v]) => (v as number) > 0)),
        ...(LIB_VARIANTS[kind]?.includes(String((p.params as Row).variant)) ? { variant: String((p.params as Row).variant) } : {}) }
      : undefined;
    const profile = shape === 'extrude' || shape === 'lathe' ? pts2(p.profile, 48) : undefined;
    const pathPts = shape === 'tube' ? pts3(p.path, 24) : undefined;
    if ((profile && profile.length < 3) || (pathPts && pathPts.length < 2)) shape = 'box';
    // A child is placed relative to its parent and moves with it (a bolt in a pan, a pad in a caliper).
    const parent = typeof p.parent === 'string' && seen.has(p.parent) ? p.parent : undefined;
    seen.add(id);
    return {
      id, name: String(p.name ?? '').slice(0, 60), shape, parent, label: p.label !== false, ...(shape === 'lib' ? { kind, params } : {}),
      size: vec(p.size, 0.005, 3, 0.2), position: vec(p.position, -3, 3), rotation: vec(p.rotation, -7, 7),
      ...(shape === 'extrude' || shape === 'lathe' ? { profile } : {}), ...(shape === 'tube' ? { path: pathPts, radius: num(p.radius, 0.003, 0.3, 0.02) } : {}),
      depth: num(p.depth, 0.002, 3, 0.05), ...matOf(p), opacity: num(p.opacity, 0.15, 1, 1), accent: p.accent === true,
    };
  });
  const ids = new Set(parts.map((p) => p.id));
  const steps = (Array.isArray(raw.steps) ? (raw.steps as Row[]) : []).slice(0, Math.max(stepCount, 1) + 2).map((s) => ({
    text: scrubSpecs(String(s.text ?? '')).slice(0, 300),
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

const PROMPT = `You build 3D walkthroughs of car repairs for technicians on a phone, in the style of a detailed engineering CAD assembly (Fusion 360 / SolidWorks look): accurate proportions, real dimensions, every recognisable detail, but clean. The viewer draws black feature edges on every shape automatically.
PART LIBRARY (use these whenever the part exists here: they are hand-built with full detail; give "shape":"lib","kind":"...", optional "params", sizes in metres):
- cv_axle: along X, inner/transmission end at -X, outer/wheel end at +X; tripod housing, splines, circlip, both boots with folds and clamps, outer bell, ABS tone ring, splined stub, threads, axle nut, cotter pin. params: length (default 0.75), shaft (diameter, 0.026)
- brake_rotor: axis X, disc in the YZ plane at x=0, hat toward -X, vented with vanes. params: d (0.30), thickness (0.026), studs (5)
- brake_drum: axis X like a rotor; backing plate, shoes, wheel cylinder, spring, drum. params: d (0.23), studs
- caliper: sits on top (+Y) of a rotor of diameter d centred at the origin. variant "floating" (sliding, piston side -X, slide pins) or "fixed" (opposed pistons both sides, no slide pins; params pistons: total count). params: d, variant, pistons
- caliper_bracket: same placement as caliper. params: d
- brake_pad: face normal X; backing plate, friction block, slot, wear indicator. params: width, height, thickness
- wheel_tire: axis X; tire with tread grooves, rim, 5 spokes, lug nuts, centre cap. params: d (0.66), width (0.225), rim (0.43)
- hub_knuckle: hub axis X (wheel side +X), studs, bearing housing, knuckle, steering arm, ball joint and strut bosses
- control_arm: horizontal in XZ, outer (wheel) end at +X. variant "a_arm" (one-piece A-arm, two bushings + ball joint), "l_arm" (L-shaped lower arm: front bushing + big vertical rear bushing + ball joint), "link" (one straight link, bushing at each end), "link_bj" (straight link, bushing + ball joint). Multi-link suspensions = SEVERAL separate link/link_bj parts, one per real link, each at its real position and angle. params: length (0.4), variant
- tie_rod_end: rod along X, threads, jam nut, housing, boot, stud, castle nut, cotter pin. params: length (0.2)
- strut: axis Y, bottom at y=0. variant "strut" (MacPherson strut with coil spring, seats, top mount) or "shock" (separate shock absorber, eyes/stem, no spring). params: length (0.55), coils (6), variant
- bolt / stud (axis Y, head at y=0), nut, lug_nut (variant "nut" on studs, or "bolt" = lug bolt into the hub, e.g. most European cars), washer, cotter_pin. params: d (thread diameter), length, variant
- oil_filter (axis Y, gasket at y=0; variant "spin_on" or "cartridge" = paper element in a housing with a cap; params d, height, variant), drain_plug, oil_pan (flange at y=0, hangs below, length along X; params width, length, height)
- spark_plug (axis Y, tip at y=0), ignition_coil, pulley (axis X; params d, ribs)
Rotate/position library parts to fit the vehicle layout (rotation in radians). Use "params" only to match this vehicle's real sizes.
PART LAYOUT FOR THIS CAR: the request lists the layout the guide confirmed with 2+ sources (suspension design, number and type of arms/links,
caliper type, lug nuts vs bolts, filter type, drum vs disc...). Follow it EXACTLY: same number of arms/links, the right variants, nothing extra.
Never draw a generic part where the confirmed layout says otherwise. If a layout item is listed as NOT confirmed, draw only what the guide
steps name, as plainly as possible, and do not add parts or detail you aren't sure this car has.
For anything not in the library, build it from shapes: box [w,h,d]; roundbox [w,h,d]; cylinder [diameter,height]; hex [across-corners,height]; sphere [diameter]; torus [diameter,thickness]; cone [diameter,height]; capsule [diameter,length]; extrude ("profile" [[x,y],...] 3-32 points, "depth"); lathe ("profile" [[radius,y],...] around Y); tube ("path" [[x,y,z],...], "radius"). Add details as children with "parent":"<id>" (relative position).
If unsure how parts look or sit on this vehicle, use web search to check. Y up, ground y=0, the assembly centred near the origin within -1.5..1.5. Up to 50 parts. "label": true only on main parts.
Materials for shapes: "material" = aluminum, cast aluminum, steel, cast iron, black steel, rubber, plastic, gasket, painted. Mark the part(s) being replaced with "accent": true (shown orange).
One step per guide step, in order: "focus" (ids), "actions" (move = absolute new position, rotate = absolute radians, hide, show), optional "arrow" [from,to]. Changes carry forward. Pull parts out along their real removal direction.
Reply with compact JSON only (no prose, no line breaks, numbers with at most 3 decimals):
{"title":"...","camera":[x,y,z],"parts":[{"id":"axle","name":"Front CV axle","shape":"lib","kind":"cv_axle","params":{"length":0.72},"position":[-0.4,0.35,0],"rotation":[0,0,0],"accent":true,"label":true},{"id":"rotor","name":"Brake rotor","shape":"lib","kind":"brake_rotor","position":[0.05,0.35,0],"rotation":[0,0,0],"label":true}],"steps":[{"text":"short step","focus":["axle"],"actions":[{"part":"axle","move":[-0.6,0.35,0]}],"arrow":[[0,0.35,0],[-0.2,0.35,0]]}]}`;

/** Find the scene JSON in a reply: the largest {...} that parses and has parts. */
export function extractModel(text: string): Row | undefined {
  let best: Row | undefined;
  for (let i = text.indexOf('{'); i !== -1 && i < text.length; i = text.indexOf('{', i + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) {
        try { const o = JSON.parse(text.slice(i, j + 1)) as Row; if (Array.isArray(o.parts) && (!best || (o.parts as unknown[]).length > (best.parts as unknown[]).length)) best = o; } catch { /* not JSON */ }
        break;
      }
    }
    if (best) break;
  }
  return best;
}

/** One model request; follows pause_turn (long web searches) up to 3 times. Returns undefined if the reply is unusable. */
async function askForModel(ask: string, search: boolean): Promise<Row | undefined> {
  const messages: Row[] = [{ role: 'user', content: ask }];
  let text = '';
  for (let round = 0; round < 4; round++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': String(process.env.ANTHROPIC_API_KEY), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6', max_tokens: 20000, system: PROMPT, messages,
        ...(search ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }] } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Row;
    if (!res.ok) {
      if (res.status === 429 || res.status === 529) throw fail(503, 'Claude is busy. Try again in a minute.');
      throw fail(502, `3D model failed: ${String(((data.error ?? {}) as Row).message ?? res.status)}`);
    }
    const blocks = (data.content ?? []) as Row[];
    text += blocks.filter((b) => b.type === 'text').map((b) => String(b.text)).join('');
    process.stdout.write(`model3d ${JSON.stringify({ round, search, stop: data.stop_reason, chars: text.length })}\n`);
    if (data.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: blocks }); continue; }
    if (data.stop_reason === 'max_tokens') return undefined;
    break;
  }
  return extractModel(text);
}

/** The guide's layout specs (how this car's parts are built), confirmed or not. */
export function layoutOf(guide: Row): Array<{ item: string; value: string; confirmed: boolean }> {
  return ((guide.specs ?? []) as Row[]).filter((x) => x.kind === 'layout').map((x) => ({ item: String(x.item), value: String(x.value ?? ''), confirmed: Boolean(x.confirmed) }));
}

/** The 3D walkthrough for a guide: from the store, or built now (once). */
/** `also`: older keys to look under first (a model saved before models were shared between vehicles). */
export async function modelFor(key: string, guide: Row, also: string[] = []): Promise<Row> {
  if (!process.env.ANTHROPIC_API_KEY) throw fail(503, '3D models are not set up yet (ANTHROPIC_API_KEY on Railway).');
  const all = await load();
  for (const k of [...also, key]) if (all[k]) return { ...all[k], cached: true };
  const running = pending.get(key);
  if (running) return running;
  const steps = ((guide.sections ?? []) as Row[]).flatMap((s) => ((s.steps ?? []) as Row[]).map((x) => String(x.text)));
  const layout = layoutOf(guide);
  const ask = `Vehicle: ${String(guide.vehicle ?? '')}${guide.engine ? ` (${String(guide.engine)})` : ''}\nJob: ${String(guide.title || guide.job)}\nGuide steps (${steps.length}):\n${steps.map((t, i) => `${i + 1}. ${t}`).join('\n')}`
    + `\n\nPart layout for this car:\n${layout.length ? layout.map((x) => `- ${x.item}: ${x.confirmed ? `${x.value} (CONFIRMED, 2+ sources)` : 'NOT confirmed'}`).join('\n') : '- none listed (NOT confirmed)'}`;
  const p = (async () => {
    // First try with a quick web search for part shapes; if that reply is cut off or unreadable, try once more
    // without search and with fewer, simpler shapes so it always fits.
    let raw = await askForModel(ask, true);
    if (!raw) raw = await askForModel(ask + '\n\nKeep it compact: at most 40 shapes, profiles of at most 12 points, numbers with 2 decimals.', false);
    if (!raw) throw fail(502, "The 3D model didn't come out right this time. Try again in a minute.");
    const out = { ...cleanModel(raw, steps.length), layout, layoutConfirmed: layout.length > 0 && layout.every((x) => x.confirmed), madeAt: new Date().toISOString() };
    all[key] = out;
    await store();
    return out;
  })();
  pending.set(key, p);
  try { return await p; } finally { pending.delete(key); }
}
